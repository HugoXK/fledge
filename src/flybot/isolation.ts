// #109: a per-repository FlyBot is a container on a host shared with every other
// tenant, so its `docker run` arguments are a security boundary. They live here,
// in one function, so the isolation check can start a container with exactly the
// flags the product starts and prove the boundary from the inside.

import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export interface FlybotContainerInput {
  container: string
  network: string
  dataDir: string
  uid: number
  gid: number
  dshPort: number
  memory: string
  cpus: string
  image: string
  modelKey: string
  /** Overrides the entrypoint command; the isolation check runs a probe instead. */
  command?: string
}

// A read-only root has to name its writable paths. `/tmp` is the process temp
// directory; `noexec` would block the native-addon loader, which copies a binary
// into the temp directory and executes it, so the loader's cache is disabled in
// the environment below instead of leaving `/tmp` executable.
const TMPFS = '/tmp:rw,noexec,nosuid,size=64m'

// The data directory is the one host path a tenant container sees, so it is
// checked before it becomes a mount. A relative path is resolved by the Docker
// daemon against its own working directory, so it can point at another tenant's
// tree, and a missing one is created by Docker as root, so neither may reach
// `docker run` as written.
function checkedMountSource(dataDir: string): string {
  if (!isAbsolute(dataDir)) {
    throw new Error(`FlyBot data directory must be absolute, got "${dataDir}"`)
  }
  let stat
  try {
    stat = statSync(dataDir)
  } catch {
    throw new Error(`FlyBot data directory does not exist: ${dataDir}`)
  }
  if (!stat.isDirectory()) throw new Error(`FlyBot data directory is not a directory: ${dataDir}`)
  return dataDir
}

// The arguments themselves are the boundary, so they are checked once more after
// they are built: a later edit that adds a bind, a capability, a writable root, a
// root user or the host Docker socket fails here in `npm test` instead of only in
// the container-level check, which needs a daemon.
const DATA_MOUNT = '/data'

// Docker accepts both `--flag value` and `--flag=value`; every boundary option is
// checked in both spellings. Long-form mounts are refused outright because the
// builder only ever emits the single short `-v` data mount.
function hasOption(args: string[], name: string): boolean {
  return args.some((argument) => argument === name || argument.startsWith(`${name}=`))
}

function dropsAllCapabilities(args: string[]): boolean {
  return args.some((argument, index) => argument === '--cap-drop=ALL' || (argument === '--cap-drop' && args[index + 1] === 'ALL'))
}

function optionValue(args: string[], index: number, name: string): string | undefined {
  const argument = args[index] ?? ''
  if (argument === name) return args[index + 1] ?? ''
  if (argument.startsWith(`${name}=`)) return argument.slice(name.length + 1)
  return undefined
}

function optionValues(args: string[], name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const value = optionValue(args, index, name)
    if (value !== undefined) values.push(value)
  }
  return values
}

// Docker resolves a numeric user/group value by parsing it as an unsigned
// integer after the name lookup fails, so `00`, `000`, `+0` and `-0` are root
// just like `0`. The guard must reject the numeric-zero spellings, not only the
// exact strings the builder happens to avoid.
function isZeroNumericId(value: string): boolean {
  return /^[+-]?\d+$/.test(value) && Number(value) === 0
}

function assertUnprivilegedUser(user: string): void {
  const parts = user.split(':')
  const name = parts[0] ?? ''
  if (name === '' || name === 'root' || isZeroNumericId(name)) {
    throw new Error(`FlyBot container must run as an unprivileged user, got "${name}"`)
  }
  if (parts.length > 2) {
    throw new Error(`FlyBot container must run as an unprivileged user, got "${user}"`)
  }
  const group = parts[1]
  if (group !== undefined && (group === '' || group === 'root' || isZeroNumericId(group))) {
    throw new Error(`FlyBot container must run as an unprivileged group, got "${group}"`)
  }
}

// Docker's boolean options accept an attached value, so a later
// `--read-only=false` or `--read-only=0` overrides the builder's bare
// `--read-only` under last-wins. Only a value that still means true keeps the
// root read-only.
function isDockerTrue(value: string): boolean {
  return ['true', '1', 't'].includes(value.toLowerCase())
}

// Docker's shorthand syntax clusters boolean flags before a value-taking one:
// `-dm 0` is parsed as `-d -m 0`, and `-dm=0` / `-dm0` carry the value in the
// cluster. The value-taking shorthand consumes the rest of the cluster (with an
// optional leading `=`) or the next argument, so every single-dash argument is
// scanned character by character. `-m` (memory), `-v` (volume) and `-u` (user)
// are the boundary shorthands this guard must parse. Only the safe booleans
// `d`, `i` and `t` may precede them in a cluster; any other shorthand is
// ambiguous (`-em 0` could be `-e` with an attached value or `-m 0`) and is
// refused.
const SAFE_CLUSTER_BOOLEANS = new Set(['d', 'i', 't'])

// These standalone shorthands take the next argument as a value; that value is
// data, not a flag, so the scan skips it instead of parsing it.
const STANDALONE_VALUE_SHORTHANDS = new Set(['e', 'p', 'c'])

interface ShorthandValue {
  shorthand: string
  value: string
  argument: string
  /** True when the shorthand was the whole argument (`-m`, `-v`), not clustered or attached. */
  standalone: boolean
}

function shorthandValues(args: string[]): ShorthandValue[] {
  const values: ShorthandValue[] = []
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? ''
    if (argument.length < 2 || argument[0] !== '-' || argument[1] === '-') continue
    // A negative number is an option value, not a shorthand cluster.
    if (/^-\d/.test(argument)) continue
    const only = argument.length === 2 ? argument[1] : undefined
    if (only !== undefined && STANDALONE_VALUE_SHORTHANDS.has(only)) {
      index += 1
      continue
    }
    const body = argument.slice(1)
    for (let position = 0; position < body.length; position += 1) {
      const shorthand = body[position] ?? ''
      if (SAFE_CLUSTER_BOOLEANS.has(shorthand)) continue
      if (shorthand !== 'm' && shorthand !== 'v' && shorthand !== 'u') {
        throw new Error(`FlyBot container arguments must not use an ambiguous or unknown shorthand cluster, got "${argument}"`)
      }
      let value = body.slice(position + 1)
      if (value.startsWith('=')) {
        value = value.slice(1)
      } else if (value === '') {
        value = args[index + 1] ?? ''
        index += 1
      }
      values.push({ shorthand, value, argument, standalone: argument === `-${shorthand}` })
      break
    }
  }
  return values
}

function memoryOptionValues(args: string[]): string[] {
  return [
    ...optionValues(args, '--memory'),
    ...shorthandValues(args)
      .filter((occurrence) => occurrence.shorthand === 'm')
      .map((occurrence) => occurrence.value),
  ]
}

function isPositiveNumber(value: string): boolean {
  const numeric = Number(value)
  return value.trim() !== '' && Number.isFinite(numeric) && numeric > 0
}

// Docker accepts plain bytes and b/k/m/g suffixes (optionally followed by `b`)
// for memory; a zero or unparseable value removes the ceiling.
function memoryBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([bkmg]?)b?$/i.exec(value.trim())
  if (!match) return Number.NaN
  const amount = Number(match[1])
  const scale: Record<string, number> = { '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }
  return amount * (scale[(match[2] ?? '').toLowerCase()] ?? 0)
}

export function assertContainerBoundary(args: string[], dataDir: string): string[] {
  if (!args.includes('--read-only')) {
    throw new Error('FlyBot container arguments must start from a read-only root')
  }
  for (const argument of args) {
    if (argument.startsWith('--read-only=') && !isDockerTrue(argument.slice('--read-only='.length))) {
      throw new Error(`FlyBot container arguments must not disable the read-only root, got "${argument}"`)
    }
  }
  if (!dropsAllCapabilities(args)) {
    throw new Error('FlyBot container arguments must drop every capability')
  }
  if (!hasOption(args, '--user')) throw new Error('FlyBot container arguments must name an unprivileged user')
  if (!hasOption(args, '--security-opt')) {
    throw new Error('FlyBot container must keep no-new-privileges, got no --security-opt')
  }
  const networkFlags = args.filter(
    (argument) =>
      argument === '--network' ||
      argument.startsWith('--network=') ||
      argument === '--net' ||
      argument.startsWith('--net='),
  )
  if (networkFlags.length !== 1) {
    throw new Error(`FlyBot container must not add a network beyond its one isolated network, got ${networkFlags.length}`)
  }
  const network = optionValues(args, '--network')[0] ?? optionValues(args, '--net')[0] ?? ''
  if (network === '' || network === 'host' || network.startsWith('container:')) {
    throw new Error(`FlyBot container must not add a network or use the host network, got "${network}"`)
  }
  const shorthands = shorthandValues(args)
  const volumeFlags = shorthands.filter((occurrence) => occurrence.shorthand === 'v')
  for (const occurrence of shorthands) {
    if (occurrence.shorthand === 'u') assertUnprivilegedUser(occurrence.value)
  }
  for (const occurrence of volumeFlags) {
    // The builder only ever emits the single detached `-v dataDir:/data`; any
    // other spelling (`-v=...`, `-v...`, `-dv ...`) is refused outright.
    if (!occurrence.standalone) {
      throw new Error(`FlyBot container arguments must not add a bind, got "${occurrence.argument}"`)
    }
  }
  const binds: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? ''
    if (
      argument === '--volume' ||
      argument.startsWith('--volume=') ||
      argument === '--mount' ||
      argument.startsWith('--mount=')
    ) {
      throw new Error(`FlyBot container arguments must not add a bind, got "${argument}"`)
    }
    if (argument === '--privileged' || argument.startsWith('--privileged=')) {
      throw new Error(`FlyBot container arguments must not use privileged mode, got "${argument}"`)
    }
    if (argument === '--device' || argument.startsWith('--device=')) {
      throw new Error(`FlyBot container arguments must not add a device, got "${argument}"`)
    }
    if (argument === '--cap-add' || argument.startsWith('--cap-add=')) {
      throw new Error(`FlyBot container arguments must not add a capability, got "${argument}"`)
    }
    if (argument === '--group-add' || argument.startsWith('--group-add=')) {
      throw new Error(`FlyBot container arguments must not add a supplementary group, got "${argument}"`)
    }
    if (argument === '--volumes-from' || argument.startsWith('--volumes-from=')) {
      throw new Error(`FlyBot container arguments must not use --volumes-from to import volumes, got "${argument}"`)
    }
    // Docker reads these files on the host in the client, not through a bind,
    // so either option would hand the tenant a host file it never mounted.
    if (argument === '--env-file' || argument.startsWith('--env-file=')) {
      throw new Error(`FlyBot container arguments must not read host files with --env-file, got "${argument}"`)
    }
    if (argument === '--label-file' || argument.startsWith('--label-file=')) {
      throw new Error(`FlyBot container arguments must not read host files with --label-file, got "${argument}"`)
    }
    for (const [name, message] of [
      ['--pid', "FlyBot container must not share the host PID namespace or join another container's PID namespace"],
      ['--ipc', "FlyBot container must not share the host IPC namespace or join another container's IPC namespace"],
      ['--uts', 'FlyBot container must not share the host UTS namespace'],
      ['--cgroupns', 'FlyBot container must not share the host cgroup namespace'],
    ] as const) {
      if (argument === name || argument.startsWith(`${name}=`)) {
        throw new Error(`${message}, got "${argument}"`)
      }
    }
    const user = optionValue(args, index, '--user')
    if (user !== undefined) assertUnprivilegedUser(user)
    const securityOpt = optionValue(args, index, '--security-opt')
    if (securityOpt !== undefined && securityOpt !== 'no-new-privileges') {
      throw new Error(`FlyBot container must keep no-new-privileges, got "${securityOpt}"`)
    }
    const capabilityDrop = optionValue(args, index, '--cap-drop')
    if (capabilityDrop !== undefined && capabilityDrop !== 'ALL') {
      const spelled = argument === '--cap-drop' ? `${argument} ${capabilityDrop}` : argument
      throw new Error(`FlyBot container arguments must drop every capability, got "${spelled}"`)
    }
  }
  for (const occurrence of volumeFlags) binds.push(occurrence.value)
  // Only a mount can reach the host socket; the probe command that proves it is
  // absent from inside names the path on purpose, so argument text is not a
  // mount and must not be refused.
  if (binds.some((bind) => (bind.split(':')[0] ?? '').includes('docker.sock'))) {
    throw new Error('FlyBot container must never mount the host Docker socket')
  }
  if (binds.length !== 1) {
    throw new Error(`FlyBot container must mount exactly one host path, got ${binds.length}`)
  }
  const [source, target] = (binds[0] ?? '').split(':')
  if (source !== dataDir || target !== DATA_MOUNT) {
    throw new Error(`FlyBot container must mount the repository data directory at ${DATA_MOUNT}, got "${binds[0] ?? ''}"`)
  }
  const ceilings: Array<[string, string[], (value: string) => boolean]> = [
    ['--pids-limit', optionValues(args, '--pids-limit'), (value) => /^\d+$/.test(value.trim()) && Number(value) > 0],
    ['--memory', memoryOptionValues(args), (value) => memoryBytes(value) > 0],
    ['--cpus', optionValues(args, '--cpus'), isPositiveNumber],
  ]
  for (const [name, values, valid] of ceilings) {
    if (values.length !== 1) {
      throw new Error(`FlyBot container must keep exactly one ${name} ceiling, got ${values.length}`)
    }
    if (!valid(values[0] ?? '')) {
      throw new Error(`FlyBot container must keep a positive ${name} ceiling, got "${values[0] ?? ''}"`)
    }
  }
  return args
}

// No process inside the container may raise its own limits or gain privileges:
// no capability survives, and the setuid bit cannot add one back.
export function flybotContainerArgs(input: FlybotContainerInput): string[] {
  const dataDir = checkedMountSource(input.dataDir)
  if (!Number.isInteger(input.uid) || input.uid === 0) {
    throw new Error(`FlyBot container must run as a non-root uid, got "${input.uid}"`)
  }
  if (!Number.isInteger(input.gid) || input.gid === 0) {
    throw new Error(`FlyBot container must run as a non-root gid, got "${input.gid}"`)
  }
  return assertContainerBoundary([
    'run', '-d',
    '--name', input.container,
    '--network', input.network,
    '-p', `127.0.0.1:${input.dshPort}:3081`,
    '-v', `${dataDir}:/data`,
    '--user', `${input.uid}:${input.gid}`,
    '--memory', input.memory,
    '--cpus', input.cpus,
    '--pids-limit', '512',
    '--read-only',
    '--tmpfs', TMPFS,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--restart', 'no',
    '--entrypoint', '/bin/sh',
    '-e', 'HOME=/data',
    '-e', 'DSH_HOME=/data',
    // A hidden constraint, not a preference: the loader writes its native
    // binary into `os.tmpdir()` and `require()`s it, so a `noexec` /tmp makes the
    // web profile fail to start. Disabling the cache loads the binary in place.
    '-e', 'NARB_DISABLE_NATIVE_CACHE=1',
    '-e', 'NPM_CONFIG_REGISTRY=https://registry.npmmirror.com',
    '-e', 'npm_config_registry=https://registry.npmmirror.com',
    '-e', `FLEDGE_MODEL_KEY=${input.modelKey}`,
    input.image,
    '-c', input.command ?? 'node /opt/flybot/docker/entrypoint.mjs >> /data/dsh-web.log 2>&1 & exec node /data/tcp-proxy.mjs',
  ], dataDir)
}
