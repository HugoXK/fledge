// #1224: the users/identity domain leaves `Store`. This file owns the six tables
// the card names — `users`, `sessions`, `approval_tokens`, `api_tokens`,
// `user_models` and `gate_sessions` — behind one facade. `Store` keeps methods
// with the same signatures and delegates here, so call sites do not move.
//
// The facade receives the already-open connection through `UsersPort` and never
// opens its own: one `DatabaseSync`, one `BEGIN IMMEDIATE` (in `Store`), no nested
// transaction. `migrateIdentity()` and the identity tables it writes stay in
// `Store`, because that migration spans users and repos.
import { nowIso } from '../lib/time.js'
import type {
  ApiTokenRow,
  ApprovalRow,
  GateSessionInput,
  GateSessionRow,
  GateSessionStatus,
  SessionRow,
  UserModelRow,
  UserRole,
  UserRow,
  UserStatus,
} from '../db.js'

/** The slice of `Store` this facade uses. `Store` satisfies it structurally. */
export interface UsersPort {
  get<T>(sql: string, ...params: unknown[]): T | undefined
  all<T>(sql: string, ...params: unknown[]): T[]
  run(sql: string, ...params: unknown[]): void
  runChanges(sql: string, ...params: unknown[]): number
  /**
   * The identity graph write that follows an account upsert. Its tables
   * (`tenants`, `projects`, `principals`) are outside this facade, so the port
   * carries the one cross-domain call rather than widening the facade's tables.
   */
  ensureIdentityForUser(user: UserRow, at?: string): void
}

export class Users {
  constructor(private readonly port: UsersPort) {}

  userById(id: string): UserRow | undefined {
    return this.port.get<UserRow>('SELECT * FROM users WHERE id = ?', id)
  }

  userByGithubId(githubId: number): UserRow | undefined {
    return this.port.get<UserRow>('SELECT * FROM users WHERE github_id = ?', githubId)
  }

  userByLogin(login: string): UserRow | undefined {
    return this.port.get<UserRow>('SELECT * FROM users WHERE lower(login) = lower(?)', login)
  }

  listUsers(status?: UserStatus): UserRow[] {
    if (status === undefined) return this.port.all<UserRow>('SELECT * FROM users ORDER BY created_at DESC')
    return this.port.all<UserRow>('SELECT * FROM users WHERE status = ? ORDER BY created_at DESC', status)
  }

  setUserStatus(id: string, status: UserStatus, by: string): void {
    const at = status === 'approved' ? nowIso() : null
    this.port.run(
      'UPDATE users SET status = ?, approved_at = COALESCE(?, approved_at), approved_by = ?, reviewed_at = ? WHERE id = ?',
      status,
      at,
      by,
      nowIso(),
      id,
    )
  }

  markApprovalSent(id: string): void {
    this.port.run('UPDATE users SET approval_sent_at = ? WHERE id = ?', nowIso(), id)
  }

  setUserRole(id: string, role: UserRole): void {
    this.port.run('UPDATE users SET role = ? WHERE id = ?', role, id)
  }

  ensureSuperadmin(login: string): void {
    if (login === '') return
    this.port.run("UPDATE users SET role = 'superadmin' WHERE lower(login) = lower(?) AND role != 'superadmin'", login)
  }

  setUserQuota(id: string, quotaCny: number): void {
    this.port.run('UPDATE users SET quota_cny = ? WHERE id = ?', quotaCny, id)
  }

  setUserQuotaUnlimited(id: string, unlimited: boolean): void {
    this.port.run('UPDATE users SET quota_unlimited = ? WHERE id = ?', unlimited ? 1 : 0, id)
  }

  setEmailJobUpdates(id: string, enabled: boolean): void {
    this.port.run('UPDATE users SET email_job_updates = ? WHERE id = ?', enabled ? 1 : 0, id)
  }

  setEmailDailyDigest(id: string, enabled: boolean): void {
    this.port.run('UPDATE users SET email_daily_digest = ? WHERE id = ?', enabled ? 1 : 0, id)
  }

  setEmailJobSuccess(id: string, enabled: boolean): void {
    this.port.run('UPDATE users SET email_job_success = ? WHERE id = ?', enabled ? 1 : 0, id)
  }

  // #1069: both nil/empty is the off state, and a half window never persists.
  setUserQuietHours(id: string, start: string | null, end: string | null): void {
    const isOff = start === null || start === '' || end === null || end === ''
    this.port.run(
      'UPDATE users SET quiet_hours_start = ?, quiet_hours_end = ? WHERE id = ?',
      isOff ? null : start, isOff ? null : end, id,
    )
  }

  setNotifyEmail(id: string, email: string | null): void {
    this.port.run('UPDATE users SET notify_email = ? WHERE id = ?', email, id)
  }

  addUserUsage(id: string, usd: number): void {
    this.port.run('UPDATE users SET quota_used_usd = quota_used_usd + ? WHERE id = ?', usd, id)
  }

  userReadyForScheduling(userId: string): boolean {
    return this.userById(userId)?.status === 'approved'
  }

  setUserGithubToken(id: string, encrypted: string | null, scopes = ''): void {
    this.port.run('UPDATE users SET github_token_enc = ?, github_token_scopes = ? WHERE id = ?', encrypted, scopes, id)
  }

  setUserOwnModel(id: string, baseUrl: string | null, keyEnc: string | null, model: string | null): void {
    this.port.run('UPDATE users SET own_llm_base_url = ?, own_llm_key_enc = ?, own_llm_model = ? WHERE id = ?', baseUrl, keyEnc, model, id)
  }

  setUserAllowPrivateModels(id: string, allow: boolean): void {
    this.port.run('UPDATE users SET allow_private_models = ? WHERE id = ?', allow ? 1 : 0, id)
  }

  listUserModels(userId: string): UserModelRow[] {
    return this.port.all<UserModelRow>('SELECT * FROM user_models WHERE user_id = ? ORDER BY created_at ASC', userId)
  }

  userModelById(id: string, userId: string): UserModelRow | undefined {
    return this.port.get<UserModelRow>('SELECT * FROM user_models WHERE id = ? AND user_id = ?', id, userId)
  }

  createUserModel(input: { id: string; userId: string; label: string; baseUrl: string; keyEnc: string; model: string; allowPrivate: boolean }): UserModelRow {
    this.port.run(
      'INSERT INTO user_models (id, user_id, label, base_url, key_enc, model, allow_private, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.id, input.userId, input.label, input.baseUrl, input.keyEnc, input.model, input.allowPrivate ? 1 : 0, nowIso(), nowIso(),
    )
    return this.port.get<UserModelRow>('SELECT * FROM user_models WHERE id = ?', input.id)!
  }

  updateUserModel(id: string, userId: string, patch: Partial<Pick<UserModelRow, 'label' | 'base_url' | 'key_enc' | 'model' | 'allow_private'>>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return
    const sets = entries.map(([key]) => `${key} = ?`).join(', ')
    this.port.run(`UPDATE user_models SET ${sets}, updated_at = ? WHERE id = ? AND user_id = ?`, ...entries.map(([, value]) => value), nowIso(), id, userId)
  }

  deleteUserModel(id: string, userId: string): void {
    this.port.run('DELETE FROM user_models WHERE id = ? AND user_id = ?', id, userId)
  }

  createSession(input: { idHash: string; userId: string; expiresAt: string; recentAuthAt: string; ip: string | null; userAgent: string | null }): void {
    this.port.run(
      'INSERT INTO sessions (id_hash, user_id, created_at, expires_at, recent_auth_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
      input.idHash,
      input.userId,
      nowIso(),
      input.expiresAt,
      input.recentAuthAt,
      input.ip,
      input.userAgent,
    )
  }

  /** Records a fresh GitHub re-authentication on an existing session. */
  markRecentAuth(idHash: string, at: string = nowIso()): void {
    this.port.run('UPDATE sessions SET recent_auth_at = ? WHERE id_hash = ?', at, idHash)
  }

  getSession(idHash: string): SessionRow | undefined {
    return this.port.get<SessionRow>('SELECT * FROM sessions WHERE id_hash = ? AND expires_at > ?', idHash, nowIso())
  }

  deleteSession(idHash: string): void {
    this.port.run('DELETE FROM sessions WHERE id_hash = ?', idHash)
  }

  listSessions(userId: string): SessionRow[] {
    return this.port.all<SessionRow>(
      'SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC',
      userId,
      nowIso(),
    )
  }

  deleteSessionOfUser(userId: string, idHash: string): boolean {
    return this.port.runChanges('DELETE FROM sessions WHERE id_hash = ? AND user_id = ?', idHash, userId) > 0
  }

  deleteOtherSessions(userId: string, keepIdHash: string): number {
    return this.port.runChanges('DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?', userId, keepIdHash)
  }

  deleteExpiredSessions(): void {
    this.port.run('DELETE FROM sessions WHERE expires_at <= ?', nowIso())
  }

  createApprovalToken(tokenHash: string, userId: string, action: 'approve' | 'reject', expiresAt: string): void {
    this.port.run('INSERT INTO approval_tokens (token_hash, user_id, action, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', tokenHash, userId, action, nowIso(), expiresAt)
  }

  findApprovalToken(tokenHash: string): ApprovalRow | undefined {
    return this.port.get<ApprovalRow>('SELECT * FROM approval_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', tokenHash, nowIso())
  }

  useApprovalToken(tokenHash: string): void {
    this.port.run('UPDATE approval_tokens SET used_at = ? WHERE token_hash = ?', nowIso(), tokenHash)
  }

  /** Removes a user's unused approval links so only the newest pair can be redeemed. */
  invalidateUnusedApprovalTokens(userId: string): number {
    return this.port.runChanges('DELETE FROM approval_tokens WHERE user_id = ? AND used_at IS NULL', userId)
  }

  createApiToken(input: { id: string; userId: string; kind: string; name: string; tokenHash: string; prefix: string; repoId?: string | null; scope?: string; expiresAt: string | null }): ApiTokenRow {
    this.port.run(
      'INSERT INTO api_tokens (id, user_id, kind, name, token_hash, prefix, repo_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.id,
      input.userId,
      input.kind,
      input.name,
      input.tokenHash,
      input.prefix,
      input.repoId ?? null,
      input.scope ?? 'gateway',
      input.expiresAt,
      nowIso(),
    )
    return this.port.get<ApiTokenRow>('SELECT * FROM api_tokens WHERE id = ?', input.id)!
  }

  findApiToken(tokenHash: string): ApiTokenRow | undefined {
    return this.port.get<ApiTokenRow>('SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)', tokenHash, nowIso())
  }

  touchApiToken(id: string): void {
    this.port.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowIso(), id)
  }

  revokeApiToken(id: string, userId: string): boolean {
    return (
      this.port.runChanges(
        'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
        nowIso(),
        id,
        userId,
      ) > 0
    )
  }

  listApiTokens(userId: string): ApiTokenRow[] {
    return this.port.all<ApiTokenRow>('SELECT * FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC', userId)
  }

  createGateSession(input: GateSessionInput): GateSessionRow {
    const at = nowIso()
    this.port.run(
      `INSERT INTO gate_sessions
        (id, repo_id, status, base_sha, plan_json, plan_hash, confirmed_by, confirmed_at, pr_url, branch, error_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.repoId,
      input.status,
      input.baseSha,
      input.planJson,
      input.planHash,
      input.confirmedBy ?? null,
      input.confirmedAt ?? null,
      input.prUrl ?? null,
      input.branch ?? null,
      input.errorCode ?? null,
      at,
      at,
    )
    return this.getGateSession(input.id)!
  }

  getGateSession(id: string): GateSessionRow | undefined {
    return this.port.get<GateSessionRow>('SELECT * FROM gate_sessions WHERE id = ?', id)
  }

  getGateSessionForRepo(repoId: string, id: string): GateSessionRow | undefined {
    return this.port.get<GateSessionRow>('SELECT * FROM gate_sessions WHERE repo_id = ? AND id = ?', repoId, id)
  }

  updateGateSession(
    id: string,
    patch: Partial<Pick<GateSessionRow, 'status' | 'confirmed_by' | 'confirmed_at' | 'pr_url' | 'branch' | 'error_code' | 'plan_json' | 'plan_hash'>>,
  ): GateSessionRow | undefined {
    const keys = Object.keys(patch) as Array<keyof typeof patch>
    if (keys.length === 0) return this.getGateSession(id)
    const assignments = keys.map((key) => `${key} = ?`)
    this.port.run(
      `UPDATE gate_sessions SET ${assignments.join(', ')}, updated_at = ? WHERE id = ?`,
      ...keys.map((key) => patch[key] ?? null),
      nowIso(),
      id,
    )
    return this.getGateSession(id)
  }

  claimGateSession(id: string, from: GateSessionStatus, to: GateSessionStatus): GateSessionRow | undefined {
    const changed = this.port.runChanges(
      'UPDATE gate_sessions SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
      to,
      nowIso(),
      id,
      from,
    )
    if (changed === 0) return undefined
    return this.getGateSession(id)
  }

  listGateSessionsForRepo(repoId: string, limit = 50): GateSessionRow[] {
    return this.port.all<GateSessionRow>(
      'SELECT * FROM gate_sessions WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      repoId,
      limit,
    )
  }

  // #1224: the login upsert is an account write. The identity rows that follow
  // it go through the port, so this facade still owns exactly the six tables.
  upsertGithubUser(input: {
    id: string
    githubId: number
    login: string
    name: string | null
    email: string | null
    avatarUrl: string | null
    isAdmin: boolean
    isSuperAdmin?: boolean
    initialQuotaCny: number
  }): UserRow {
    const existing = this.userByGithubId(input.githubId)
    const at = nowIso()
    const role = input.isSuperAdmin === true ? 'superadmin' : input.isAdmin ? 'admin' : undefined
    if (existing !== undefined) {
      this.port.run(
        'UPDATE users SET login=?, name=?, email=?, avatar_url=?, last_login_at=?, role=? WHERE id=?',
        input.login,
        input.name,
        input.email,
        input.avatarUrl,
        at,
        role ?? existing.role,
        existing.id,
      )
      const updated = this.userById(existing.id)!
      this.port.ensureIdentityForUser(updated)
      return updated
    }
    const privileged = role !== undefined
    this.port.run(
      `INSERT INTO users (id, github_id, login, name, email, avatar_url, status, role, quota_cny, quota_used_usd, created_at, approved_at, approved_by, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      input.id,
      input.githubId,
      input.login,
      input.name,
      input.email,
      input.avatarUrl,
      privileged ? 'approved' : 'onboarding',
      role ?? 'user',
      input.initialQuotaCny,
      at,
      privileged ? at : null,
      privileged ? 'system' : null,
      at,
    )
    const created = this.userById(input.id)!
    this.port.ensureIdentityForUser(created)
    return created
  }

  submitApplication(
    id: string,
    input: {
      name: string
      disclaimerVersion: string
      securityVersion: string
      agreementHash: string
      ip: string | null
      userAgent: string | null
    },
  ): boolean {
    const at = nowIso()
    return this.port.runChanges(
      `UPDATE users SET status = 'pending', disclaimer_name = ?, disclaimer_version = ?, disclaimer_accepted_at = ?,
       security_version = ?, security_accepted_at = ?, agreement_hash = ?, application_submitted_at = ?,
       application_ip = ?, application_ua = ? WHERE id = ? AND status = 'onboarding'`,
      input.name,
      input.disclaimerVersion,
      at,
      input.securityVersion,
      at,
      input.agreementHash,
      at,
      input.ip,
      input.userAgent,
      id,
    ) > 0
  }

  queuePosition(id: string): number | null {
    const user = this.userById(id)
    if (user === undefined || user.status !== 'pending') return null
    const row = this.port.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM users WHERE status = 'pending' AND COALESCE(application_submitted_at, created_at) < COALESCE(?, created_at)",
      user.application_submitted_at,
    )
    return Number(row?.n ?? 0) + 1
  }

  pendingTotal(): number {
    const row = this.port.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'")
    return Number(row?.n ?? 0)
  }
}
