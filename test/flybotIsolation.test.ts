import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertContainerBoundary, flybotContainerArgs, type FlybotContainerInput } from '../src/flybot/isolation.js'

const execFileAsync = promisify(execFile)

// #109: every per-repository FlyBot runs as a Docker container on the same host
// as every other tenant, so the run arguments are a security boundary and not
// just a convenience. These assertions are the contract the product's own run
// arguments must keep; the container-level proof — that a real container
// actually is read-only and capability-free from the inside — lives in
// `scripts/isolation-check.ts`, which runs where a Docker daemon exists and
// exits non-zero where it does not.

function sourceOf(path: string): string {
  const url = new URL(`../${path}`, import.meta.url)
  return existsSync(url) ? readFileSync(url, 'utf8') : ''
}

// The flags may live in the instance manager or in a dedicated builder module;
// either way the product starts the container with them, so both files count.
function runArgsSource(): string {
  return ['src/flybot/isolation.ts', 'src/flybot/instances.ts'].map(sourceOf).join('\n')
}

test('the job container starts with a read-only root and no host Docker socket', () => {
  const source = runArgsSource()
  assert.match(
    source,
    /'--read-only'/,
    'the container root is writable, so anything inside it can rewrite the image the next job runs from',
  )
  assert.match(
    source,
    /NARB_DISABLE_NATIVE_CACHE/,
    'the native-addon loader writes a binary into /tmp and executes it, so a noexec /tmp needs the cache disabled',
  )
  assert.match(source, /--tmpfs/, 'a read-only root must declare the writable paths explicitly instead of leaving the root writable')
})

test('the job container drops every capability and runs as an unprivileged user', () => {
  const source = runArgsSource()
  assert.match(source, /'--cap-drop',\s*'ALL'/, 'capabilities are not dropped, so a breakout keeps the default capability set')
  assert.match(source, /'--security-opt',\s*'no-new-privileges'/, 'no-new-privileges is not passed')
  assert.match(source, /'--user',/, 'the container must not run as root inside its own namespace')
  assert.match(source, /'--pids-limit'/, 'a fork bomb inside one tenant must not starve the whole host')
})

test('the isolation check exists and refuses to pass without a Docker daemon', async () => {
  const script = fileURLToPath(new URL('../scripts/isolation-check.ts', import.meta.url))
  assert.equal(
    existsSync(script),
    true,
    'scripts/isolation-check.ts must exist: the boundary is proven from inside a container, not by reading flags',
  )
  const failure = await execFileAsync('npx', ['tsx', script, '--docker', '/nonexistent/docker'], { timeout: 180_000 })
    .then(() => null)
    .catch((error: { code?: number; stderr?: string; stdout?: string }) => error)
  assert.ok(failure !== null, 'the check passed with no Docker daemon, which is exactly the silent green it must not allow')
  assert.equal(failure.code, 3, 'a missing daemon is its own outcome: exit 3, never 0')
  assert.match(String(failure.stderr ?? ''), /no Docker daemon/i)
})

test('the isolation check proves the boundary inside the container', () => {
  const source = sourceOf('scripts/isolation-check.ts')
  assert.match(source, /read-only|readonly|--read-only/, 'the check does not assert a read-only root')
  assert.match(source, /CapEff/, 'the check does not read the effective capability set from inside the container')
  assert.match(source, /Seccomp/, 'the check does not assert that a seccomp filter is loaded')
  assert.match(source, /docker\.sock/, 'the check does not assert that the host Docker socket is absent')
})

// The two blocks above read the source; these call the builder. They need no
// Docker daemon, so the arguments the product actually hands to `docker run` are
// asserted on every `npm test`, and each fact is proven both ways: the flag that
// must be there, and the tampered argument that must be refused.
const UNIT_DATA_DIR = mkdtempSync(join(tmpdir(), 'flybot-args-'))

function unitArgs(overrides: Partial<FlybotContainerInput> = {}): string[] {
  return flybotContainerArgs({
    container: 'fledge-flybot-abc123',
    network: 'fledge-abc123',
    dataDir: UNIT_DATA_DIR,
    uid: 1000,
    gid: 1000,
    dshPort: 4300,
    memory: '1g',
    cpus: '1.5',
    image: 'flybot:fledge-20261031-2213b4ca',
    modelKey: 'model-key-1',
    ...overrides,
  })
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

// The image and the entrypoint command are the last three arguments; a flag
// added by hand goes in front of them, where Docker reads it.
function withFlags(args: string[], ...extra: string[]): string[] {
  return [...args.slice(0, -3), ...extra, ...args.slice(-3)]
}

function replaceValue(args: string[], name: string, value: string): string[] {
  const copy = [...args]
  copy[copy.indexOf(name) + 1] = value
  return copy
}

function withoutPair(args: string[], name: string): string[] {
  const index = args.indexOf(name)
  return [...args.slice(0, index), ...args.slice(index + 2)]
}

test('the builder keeps a read-only root and no root mount', () => {
  const args = unitArgs()
  assert.equal(args.includes('--read-only'), true, 'the container root must be read-only')
  // A root mount would hand back the writable tree the flag exists to remove.
  assert.equal(
    args.filter((argument) => argument.startsWith('/')).some((argument) => argument.endsWith(':/')),
    false,
    'no bind may mount the container root',
  )
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--read-only'), UNIT_DATA_DIR),
    /read-only root/,
    'arguments without --read-only must be refused, not silently run',
  )
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '-v', '/:/'), UNIT_DATA_DIR),
    /repository data directory at \/data/,
    'a bind of the host root at the container root must be refused',
  )
})

test('the builder gives /tmp the one writable tmpfs and no second bind', () => {
  const args = unitArgs()
  assert.equal(flag(args, '--tmpfs'), '/tmp:rw,noexec,nosuid,size=64m', 'a read-only root declares its writable paths')
  assert.equal(args.filter((argument) => argument === '-v').length, 1, 'exactly one host path may be mounted')
  assert.throws(
    () => assertContainerBoundary(withFlags(args, '-v', `${UNIT_DATA_DIR}:/var/tmp`), UNIT_DATA_DIR),
    /exactly one host path, got 2/,
    'a second writable bind must be refused',
  )
})

test('the builder drops every capability and adds none', () => {
  const args = unitArgs()
  assert.equal(flag(args, '--cap-drop'), 'ALL', 'no capability survives into the container')
  assert.equal(args.includes('--cap-add'), false, 'nothing may add a capability back')
  assert.throws(
    () => assertContainerBoundary(withFlags(args, '--cap-add', 'SYS_ADMIN'), UNIT_DATA_DIR),
    /must not add a capability/,
    'an added capability must be refused',
  )
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '--cap-drop', 'NET_RAW'), UNIT_DATA_DIR),
    /drop every capability/,
    'dropping only some capabilities must be refused',
  )
})

test('the builder keeps no-new-privileges, not a disabled variant', () => {
  const args = unitArgs()
  assert.equal(flag(args, '--security-opt'), 'no-new-privileges')
  assert.equal(args.some((argument) => argument === '--security-opt=no-new-privileges=false'), false)
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '--security-opt', 'no-new-privileges=false'), UNIT_DATA_DIR),
    /must keep no-new-privileges/,
    'a disabled no-new-privileges must be refused however it is spelled',
  )
})

test('the guard refuses extra boundary options in long, equals and short spellings', () => {
  const args = unitArgs()
  const refused: Array<[string, string[], RegExp]> = [
    ['--volume', ['--volume', '/etc:/host'], /must not add a bind/],
    ['--volume=', ['--volume=/etc:/host'], /must not add a bind/],
    ['--mount', ['--mount', 'type=bind,source=/,target=/host'], /must not add a bind/],
    ['--mount=', ['--mount=type=bind,source=/,target=/host'], /must not add a bind/],
    ['-v=', ['-v=/etc:/host'], /must not add a bind/],
    ['-v attached', ['-v/etc:/host'], /must not add a bind|exactly one host path/],
    ['-v attached ro', ['-v/etc:/host:ro'], /must not add a bind|exactly one host path/],
    ['--privileged', ['--privileged'], /must not use privileged mode/],
    ['--privileged=', ['--privileged=true'], /must not use privileged mode/],
    ['--device', ['--device', '/dev/kmsg'], /must not add a device/],
    ['--device=', ['--device=/dev/kmsg'], /must not add a device/],
    ['--cap-add=', ['--cap-add=SYS_ADMIN'], /must not add a capability/],
    ['--cap-drop=', ['--cap-drop=NET_RAW'], /must drop every capability/],
    ['--security-opt=', ['--security-opt=seccomp=unconfined'], /must keep no-new-privileges/],
    ['--security-opt=no-new-privileges=false', ['--security-opt=no-new-privileges=false'], /must keep no-new-privileges/],
    ['--user=root', ['--user=root'], /unprivileged user/],
    ['--user=0', ['--user=0'], /unprivileged user/],
    ['--user=0:0', ['--user=0:0'], /unprivileged user/],
    ['--user=', ['--user='], /unprivileged user/],
    ['--user 0', ['--user', '0'], /unprivileged user/],
    ['--user 0:0', ['--user', '0:0'], /unprivileged user/],
    ['--user (empty)', ['--user', ''], /unprivileged user/],
    ['-u attached', ['-u0'], /unprivileged user/],
    ['-u attached equals', ['-u=0'], /unprivileged user/],
    ['-u attached name', ['-uroot'], /unprivileged user/],
    ['-v attached in a cluster', ['-iv/etc:/host'], /must not add a bind|exactly one host path/],
    ['-u attached in a cluster', ['-iu0'], /unprivileged user/],
    // #2100: numeric UID zero spellings are root to Docker.
    ['--user 00', ['--user', '00'], /unprivileged user/],
    ['--user 000', ['--user', '000'], /unprivileged user/],
    ['--user +0', ['--user', '+0'], /unprivileged user/],
    ['--user -0', ['--user', '-0'], /unprivileged user/],
    ['--user 00:1000', ['--user', '00:1000'], /unprivileged user/],
    ['--user=00', ['--user=00'], /unprivileged user/],
    ['--user=+0', ['--user=+0'], /unprivileged user/],
    ['-u00', ['-u00'], /unprivileged user/],
    ['-u+0', ['-u+0'], /unprivileged user/],
    // #2108: root group in --user and every --group-add spelling.
    ['--user 1000:0', ['--user', '1000:0'], /group|unprivileged user/],
    ['--user 1000:root', ['--user', '1000:root'], /group|unprivileged user/],
    ['--user 1000:00', ['--user', '1000:00'], /group|unprivileged user/],
    ['--user 1000:000', ['--user', '1000:000'], /group|unprivileged user/],
    ['--user 1000:+0', ['--user', '1000:+0'], /group|unprivileged user/],
    ['--user=1000:0', ['--user=1000:0'], /group|unprivileged user/],
    ['-u1000:0', ['-u1000:0'], /group|unprivileged user/],
    ['--group-add 0', ['--group-add', '0'], /group/],
    ['--group-add=0', ['--group-add=0'], /group/],
    ['--group-add root', ['--group-add', 'root'], /group/],
    // #2109: --env-file / --label-file read host files in the client.
    ['--env-file /tmp/x', ['--env-file', '/tmp/x'], /env-file|host file/],
    ['--env-file=/tmp/x', ['--env-file=/tmp/x'], /env-file|host file/],
    ['--label-file /tmp/x', ['--label-file', '/tmp/x'], /label-file|host file/],
    ['--label-file=/tmp/x', ['--label-file=/tmp/x'], /label-file|host file/],
    // #2102: a later boolean assignment must not disable the read-only root.
    ['--read-only=false', ['--read-only=false'], /read-only|must start from/],
    ['--read-only=0', ['--read-only=0'], /read-only|must start from/],
    ['--pid=host', ['--pid=host'], /host PID|must not share the host PID/],
    ['--pid host', ['--pid', 'host'], /host PID|must not share the host PID/],
    ['--ipc=host', ['--ipc=host'], /host IPC|must not share the host IPC/],
    ['--ipc host', ['--ipc', 'host'], /host IPC|must not share the host IPC/],
    ['--network=host', ['--network=host'], /host network|must not add a network/],
    ['--network host', ['--network', 'host'], /host network|must not add a network/],
    ['--network second', ['--network', 'fledge-other'], /must not add a network/],
    ['--net=host', ['--net=host'], /host network|must not add a network/],
    ['--net host', ['--net', 'host'], /host network|must not add a network/],
    ['--net=container:other', ['--net=container:other'], /host network|must not add a network/],
    ['--net container:other', ['--net', 'container:other'], /host network|must not add a network/],
    ['--net second', ['--net', 'fledge-other'], /must not add a network/],
    ['--net=second', ['--net=fledge-other'], /must not add a network/],
    ['--uts=host', ['--uts=host'], /host UTS|must not share the host UTS/],
    ['--uts host', ['--uts', 'host'], /host UTS|must not share the host UTS/],
    ['--pid=container:other', ['--pid=container:other'], /PID namespace|must not share/],
    ['--pid container:other', ['--pid', 'container:other'], /PID namespace|must not share/],
    ['--ipc=container:other', ['--ipc=container:other'], /IPC namespace|must not share/],
    ['--ipc container:other', ['--ipc', 'container:other'], /IPC namespace|must not share/],
    ['--cgroupns=host', ['--cgroupns=host'], /cgroup namespace|must not share/],
    ['--cgroupns host', ['--cgroupns', 'host'], /cgroup namespace|must not share/],
    ['--volumes-from other', ['--volumes-from', 'other'], /must not.*volume|volumes-from/],
    ['--volumes-from=other', ['--volumes-from=other'], /must not.*volume|volumes-from/],
    ['--pids-limit 0', ['--pids-limit', '0'], /pids|ceiling/],
    ['--pids-limit -1', ['--pids-limit', '-1'], /pids|ceiling/],
    ['--pids-limit=0', ['--pids-limit=0'], /pids|ceiling/],
    ['--memory 0', ['--memory', '0'], /memory|ceiling/],
    ['--memory=0', ['--memory=0'], /memory|ceiling/],
    ['-m 0', ['-m', '0'], /memory|ceiling/],
    ['-m=0', ['-m=0'], /memory|ceiling/],
    ['-m0', ['-m0'], /memory|ceiling/],
    ['-m=4g', ['-m=4g'], /memory|ceiling/],
    ['-m4g', ['-m4g'], /memory|ceiling/],
    ['-m second', ['-m', '4g'], /memory|ceiling/],
    ['-m 1m after --memory 1g', ['-m', '1m'], /memory|ceiling/],
    ['-dm 0 after --memory 1g', ['-dm', '0'], /memory|ceiling/],
    ['-dm=0 after --memory 1g', ['-dm=0'], /memory|ceiling/],
    ['-dm0 after --memory 1g', ['-dm0'], /memory|ceiling/],
    ['-im 0 after --memory 1g', ['-im', '0'], /memory|ceiling/],
    ['-tm 0 after --memory 1g', ['-tm', '0'], /memory|ceiling/],
    ['-itm 0 after --memory 1g', ['-itm', '0'], /memory|ceiling/],
    ['-dm 1g after --memory 1g', ['-dm', '1g'], /memory|ceiling/],
    ['--cpus 0', ['--cpus', '0'], /cpu|ceiling/],
    ['--cpus -1', ['--cpus', '-1'], /cpu|ceiling/],
    ['--pids-limit second', ['--pids-limit', '256'], /pids|ceiling/],
    ['--memory second', ['--memory', '4g'], /memory|ceiling/],
    ['--cpus second', ['--cpus', '2'], /cpu|ceiling/],
  ]
  for (const [label, flags, message] of refused) {
    assert.throws(
      () => assertContainerBoundary(withFlags(args, ...flags), UNIT_DATA_DIR),
      message,
      label,
    )
  }
})

test('the guard refuses clustered -v binds and ambiguous shorthand clusters', () => {
  const args = unitArgs()
  const refused: Array<[string, string[], RegExp]> = [
    ['-dv /etc:/host', ['-dv', '/etc:/host'], /must not add a bind/],
    ['-dv /var/run/docker.sock:/x', ['-dv', '/var/run/docker.sock:/x'], /must not add a bind|Docker socket/],
    ['-iv /etc:/host', ['-iv', '/etc:/host'], /must not add a bind/],
    ['-tv /etc:/host', ['-tv', '/etc:/host'], /must not add a bind/],
    ['-itv /etc:/host', ['-itv', '/etc:/host'], /must not add a bind/],
    ['-dv/etc:/host', ['-dv/etc:/host'], /must not add a bind/],
    ['-em 0 ambiguous cluster', ['-em', '0'], /ambiguous|must not/],
    ['-ep 80 ambiguous cluster', ['-ep', '80'], /ambiguous|must not/],
    ['unknown shorthand cluster', ['-x', 'value'], /ambiguous|must not/],
  ]
  for (const [label, flags, message] of refused) {
    assert.throws(
      () => assertContainerBoundary(withFlags(args, ...flags), UNIT_DATA_DIR),
      message,
      label,
    )
  }
})

test('the guard treats --net and -m as the same network and memory options', () => {
  const args = unitArgs()
  assert.doesNotThrow(
    () => assertContainerBoundary(withFlags(withoutPair(args, '--network'), '--net', 'fledge-other'), UNIT_DATA_DIR),
    'a sole private --net must count as the isolated network',
  )
  assert.doesNotThrow(
    () => assertContainerBoundary(withFlags(withoutPair(args, '--memory'), '-m', '1g'), UNIT_DATA_DIR),
    'a sole positive -m must count as the memory ceiling',
  )
  assert.doesNotThrow(
    () =>
      assertContainerBoundary(
        withFlags(withoutPair(withoutPair(args, '--network'), '--memory'), '--net', 'fledge-other', '-m', '1g'),
        UNIT_DATA_DIR,
      ),
    'a sole private --net with a sole positive -m is a legal boundary',
  )
  assert.throws(
    () => assertContainerBoundary(withFlags(withoutPair(args, '--network'), '--net=host'), UNIT_DATA_DIR),
    /host network|must not add a network/,
    'a sole --net may not use the host network',
  )
  assert.throws(
    () => assertContainerBoundary(withFlags(withoutPair(args, '--memory'), '-m=0'), UNIT_DATA_DIR),
    /memory|ceiling/,
    'a sole -m may not remove the memory ceiling',
  )
  assert.doesNotThrow(
    () => assertContainerBoundary(args, UNIT_DATA_DIR),
    'the builder argv with its exact standalone -d, -p and -v stays legal',
  )
  assert.doesNotThrow(
    () => assertContainerBoundary(withFlags(args, '-e', 'FLEDGE_TEST=-m 0'), UNIT_DATA_DIR),
    'an -e value that looks like a flag must not be parsed as one',
  )
  assert.doesNotThrow(
    () => assertContainerBoundary(withFlags(args, '--read-only=true'), UNIT_DATA_DIR),
    'an explicit true read-only assignment keeps the root read-only',
  )
  assert.doesNotThrow(
    () => assertContainerBoundary(withFlags(args, '-e', 'FLEDGE_TEST=--env-file'), UNIT_DATA_DIR),
    'an -e assignment whose text names --env-file is data, not an option',
  )
  assert.doesNotThrow(
    () => assertContainerBoundary(withFlags(args, '--user', '1000:1000'), UNIT_DATA_DIR),
    'a non-root uid and gid remain legal',
  )
})

test('the guard requires no-new-privileges to be present', () => {
  const args = unitArgs()
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--security-opt'), UNIT_DATA_DIR),
    /no-new-privileges/,
    'a container without no-new-privileges can regain privileges through a setuid binary',
  )
})

test('the guard keeps one private network and requires positive resource ceilings', () => {
  const args = unitArgs()
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '--network', 'host'), UNIT_DATA_DIR),
    /host network/,
    'a single --network may not be replaced with the host network',
  )
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--network'), UNIT_DATA_DIR),
    /network/,
    'the container must keep its isolated network',
  )
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--pids-limit'), UNIT_DATA_DIR),
    /pids|ceiling/,
    'the builder PID ceiling must not be removed',
  )
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--memory'), UNIT_DATA_DIR),
    /memory|ceiling/,
    'the builder memory ceiling must not be removed',
  )
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--cpus'), UNIT_DATA_DIR),
    /cpu|ceiling/,
    'the builder CPU ceiling must not be removed',
  )
  const positive = replaceValue(replaceValue(replaceValue(args, '--pids-limit', '256'), '--memory', '2g'), '--cpus', '2')
  assert.doesNotThrow(
    () => assertContainerBoundary(positive, UNIT_DATA_DIR),
    'positive ceiling values remain legal',
  )
})

test('the guard accepts the legal equals spellings of the boundary options', () => {
  const args = unitArgs()
  assert.equal(assertContainerBoundary(args, UNIT_DATA_DIR), args)
  assert.equal(
    args.some((argument) => /^--(volume|mount|privileged|device)(?:=|$)/.test(argument)),
    false,
    'the builder must not emit an extra bind, privilege or device option',
  )
  const equalsOnly = withFlags(
    withoutPair(withoutPair(withoutPair(args, '--cap-drop'), '--user'), '--security-opt'),
    '--cap-drop=ALL',
    '--user=1000:1000',
    '--security-opt=no-new-privileges',
  )
  assert.doesNotThrow(() => assertContainerBoundary(equalsOnly, UNIT_DATA_DIR))
})

test('the builder mounts exactly the repository data directory at /data', () => {
  const args = unitArgs()
  assert.equal(flag(args, '-v'), `${UNIT_DATA_DIR}:/data`, 'the data directory is the only host path mounted')
  assert.throws(
    () => assertContainerBoundary(withFlags(args, '-v', '/etc:/data:ro'), UNIT_DATA_DIR),
    /exactly one host path, got 2/,
    'a second bind must be refused even when it is read-only',
  )
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '-v', '/etc:/data'), UNIT_DATA_DIR),
    /repository data directory at \/data/,
    'a bind outside the repository data directory must be refused',
  )
})

test('the builder refuses a root user or no user at all', () => {
  const args = unitArgs()
  assert.equal(flag(args, '--user'), '1000:1000', 'the container runs as the invoking user, never root')
  assert.throws(() => unitArgs({ uid: 0 }), /non-root uid/, 'uid 0 must be refused')
  assert.throws(() => unitArgs({ gid: 0 }), /non-root gid/, 'gid 0 must be refused')
  assert.throws(
    () => assertContainerBoundary(withoutPair(args, '--user'), UNIT_DATA_DIR),
    /must name an unprivileged user/,
    'arguments with no --user must be refused',
  )
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '--user', 'root:root'), UNIT_DATA_DIR),
    /unprivileged user, got "root"/,
    'a named root user must be refused',
  )
})

test('the builder never mounts the host Docker socket, including as a data path', () => {
  const args = unitArgs()
  assert.equal(
    args.filter((argument) => argument.startsWith('-v')).includes('-v'),
    true,
  )
  assert.throws(
    () => assertContainerBoundary(replaceValue(args, '-v', '/var/run/docker.sock:/data'), UNIT_DATA_DIR),
    /never mount the host Docker socket/,
    'a bind whose source is the host Docker socket must be refused',
  )
  const socketDir = join(UNIT_DATA_DIR, 'docker.sock')
  mkdirSync(socketDir, { recursive: true })
  assert.throws(
    () => unitArgs({ dataDir: socketDir }),
    /never mount the host Docker socket/,
    'a repository data path that names the socket must be refused before it becomes a bind',
  )
})

test('a command that inspects the socket path is not a socket mount', () => {
  // The isolation check proves the socket is absent from inside the container,
  // so its probe command names the path. A command is not a mount and must not
  // be refused, or the check fails before it can start a container.
  const probe = "node -e \"require('node:fs').existsSync('/var/run/docker.sock')\""
  const args = unitArgs({ command: probe })
  assert.equal(args.at(-1), probe, 'the probe command reaches docker run unchanged')
  assert.equal(flag(args, '-v'), `${UNIT_DATA_DIR}:/data`, 'the only bind is still the data directory')
})

test('the builder refuses a data directory that is not an absolute existing directory', () => {
  assert.throws(
    () => unitArgs({ dataDir: 'repos/tenant/data' }),
    /must be absolute/,
    "a relative data directory is resolved by the daemon against its own working directory, so it can mount another tenant's tree",
  )
  assert.throws(
    () => unitArgs({ dataDir: join(UNIT_DATA_DIR, 'missing') }),
    /does not exist/,
    'a missing data directory would be created by Docker as root',
  )
  assert.throws(
    () => unitArgs({ dataDir: fileURLToPath(new URL('../package.json', import.meta.url)) }),
    /not a directory/,
    'a file is not a mount source for a tenant data directory',
  )
})
