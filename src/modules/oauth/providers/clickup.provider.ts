import crypto from 'crypto';

const CLICKUP_AUTHORIZE_URL = 'https://app.clickup.com/api';
const CLICKUP_TOKEN_URL = 'https://api.clickup.com/api/v2/oauth/token';
const CLICKUP_USER_URL = 'https://api.clickup.com/api/v2/user';
const CLICKUP_TEAM_URL = 'https://api.clickup.com/api/v2/team';
const DEFAULT_TIMEOUT_MS = 10_000;

export type ClickUpRoleId = 1 | 2 | 3 | 4 | number;

export interface ClickUpTeamSummary {
    id: string;
    name: string;
    role: ClickUpRoleId | null;
    roleLabel: string;
    isAdminOrOwner: boolean;
}

export interface ClickUpOAuthResult {
    accessToken: string;
    refreshToken: null;
    expiresAt: null;
    accountId: string;
    accountName: string;
    accountEmail: string;
    scopes: string[];
    metadata: {
        teamId: string;
        teamName: string;
        teams: ClickUpTeamSummary[];
        userId: string;
        username: string;
        userEmail: string;
        role: ClickUpRoleId | null;
        isWorkspaceAdmin: boolean;
    };
}

export interface ExchangeClickUpOptions {
    clientId: string;
    clientSecret: string;
    code: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
}

/**
 * Maps ClickUp numeric workspace role IDs to human-readable role labels.
 * 1 = Owner, 2 = Admin, 3 = Member, 4 = Guest.
 */
export function getClickUpRoleLabel(role: ClickUpRoleId | null | undefined): string {
    switch (role) {
        case 1:
            return 'owner';
        case 2:
            return 'admin';
        case 3:
            return 'member';
        case 4:
            return 'guest';
        default:
            return 'unknown';
    }
}

/**
 * Builds the ClickUp OAuth 2.0 authorization URL.
 * ClickUp OAuth Apps do not use granular scope query params; permissions are
 * inherited directly from the authorizing user's workspace role.
 */
export function buildClickUpAuthorizeUrl(clientId: string, callbackUrl: string, state: string): string {
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callbackUrl,
        state
    });
    return `${CLICKUP_AUTHORIZE_URL}?${params.toString()}`;
}

async function safeParseJson(res: Response): Promise<any> {
    const text = await res.text();
    if (!text) return {};
    try {
        return JSON.parse(text);
    } catch {
        return { raw: text };
    }
}

function extractClickUpError(data: any, fallback: string): string {
    if (!data || typeof data !== 'object') return fallback;
    const msg = data.err || data.error_description || data.error || data.message;
    const code = data.ECODE ? ` (${data.ECODE})` : '';
    return msg ? `${msg}${code}` : fallback;
}

/**
 * Exchanges an authorization code for a ClickUp OAuth access token and
 * fetches the authorized user's profile (including email) and workspaces.
 * Tokens are returned to the caller for short-lived claim handoff only and
 * are never persisted by Cortex-Admin.
 */
export async function exchangeClickUpCode(opts: ExchangeClickUpOptions): Promise<ClickUpOAuthResult> {
    const {
        clientId,
        clientSecret,
        code,
        fetchFn = fetch,
        timeoutMs = DEFAULT_TIMEOUT_MS
    } = opts;

    if (!clientId || !clientSecret) {
        throw new Error('ClickUp OAuth credentials are not configured on Cortex-Admin');
    }
    if (!code) {
        throw new Error('Missing authorization code from ClickUp');
    }

    const tokenRes = await fetchFn(CLICKUP_TOKEN_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
        },
        body: JSON.stringify({
            client_id: clientId,
            client_secret: clientSecret,
            code
        }),
        signal: AbortSignal.timeout(timeoutMs)
    });

    const tokenData = await safeParseJson(tokenRes);
    if (!tokenRes.ok || !tokenData?.access_token) {
        throw new Error(extractClickUpError(tokenData, `Failed to exchange ClickUp OAuth code (HTTP ${tokenRes.status})`));
    }

    const accessToken = String(tokenData.access_token);
    const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
    };

    // Fetch user identity (email/username/id) and authorized workspaces in parallel
    const [userSettled, teamsSettled] = await Promise.allSettled([
        fetchFn(CLICKUP_USER_URL, {
            method: 'GET',
            headers: authHeaders,
            signal: AbortSignal.timeout(timeoutMs)
        }),
        fetchFn(CLICKUP_TEAM_URL, {
            method: 'GET',
            headers: authHeaders,
            signal: AbortSignal.timeout(timeoutMs)
        })
    ]);

    let userId = '';
    let username = '';
    let userEmail = '';

    if (userSettled.status === 'fulfilled' && userSettled.value.ok) {
        const userPayload = await safeParseJson(userSettled.value);
        const u = userPayload?.user;
        if (u) {
            userId = u.id !== undefined && u.id !== null ? String(u.id) : '';
            username = typeof u.username === 'string' ? u.username.trim() : '';
            userEmail = typeof u.email === 'string' ? u.email.trim() : '';
        }
    }

    const teams: ClickUpTeamSummary[] = [];
    if (teamsSettled.status === 'fulfilled' && teamsSettled.value.ok) {
        const teamsPayload = await safeParseJson(teamsSettled.value);
        const rawTeams = Array.isArray(teamsPayload?.teams) ? teamsPayload.teams : [];
        for (const t of rawTeams) {
            const members = Array.isArray(t?.members) ? t.members : [];
            const matchedMember = userId
                ? members.find((m: any) => String(m?.user?.id ?? '') === userId)
                : (userEmail
                    ? members.find((m: any) => String(m?.user?.email ?? '').toLowerCase() === userEmail.toLowerCase())
                    : (members.length === 1 ? members[0] : undefined));

            const role: ClickUpRoleId | null = typeof matchedMember?.user?.role === 'number'
                ? matchedMember.user.role
                : (typeof matchedMember?.role === 'number' ? matchedMember.role : null);

            // Fallback email/username if /user failed or omitted them
            if (!userEmail && matchedMember?.user?.email) {
                userEmail = String(matchedMember.user.email).trim();
            }
            if (!username && matchedMember?.user?.username) {
                username = String(matchedMember.user.username).trim();
            }

            teams.push({
                id: String(t?.id ?? ''),
                name: String(t?.name || 'ClickUp Workspace'),
                role,
                roleLabel: getClickUpRoleLabel(role),
                isAdminOrOwner: role === 1 || role === 2
            });
        }
    }

    const primaryTeam = teams[0] || null;
    const teamId = primaryTeam?.id || '';
    const teamName = primaryTeam?.name || '';
    const primaryRole = primaryTeam?.role ?? null;
    const isWorkspaceAdmin = teams.some((t) => t.isAdminOrOwner);

    const accountId = userId || teamId || '';
    const accountName = username && teamName
        ? `${username} (${teamName})`
        : (username || teamName || userEmail || 'ClickUp User');

    const roleTag = `role:${getClickUpRoleLabel(primaryRole)}`;
    const scopes = [
        'workspace:read',
        'tasks:read',
        'user:email',
        ...(isWorkspaceAdmin ? ['webhooks:write'] : []),
        roleTag
    ];

    return {
        accessToken,
        refreshToken: null,
        expiresAt: null,
        accountId,
        accountName,
        accountEmail: userEmail,
        scopes,
        metadata: {
            teamId,
            teamName,
            teams,
            userId,
            username,
            userEmail,
            role: primaryRole,
            isWorkspaceAdmin
        }
    };
}

/**
 * Verifies the HMAC-SHA256 `X-Signature` header sent by ClickUp API webhooks.
 * Uses constant-time comparison to prevent timing attacks.
 */
export function verifyClickUpWebhookSignature(
    rawBody: Buffer | string,
    signatureHeader: string | undefined,
    secret: string
): boolean {
    if (!signatureHeader || !secret) return false;
    const expected = crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex');

    const suppliedBuf = Buffer.from(signatureHeader.trim().toLowerCase(), 'utf8');
    const expectedBuf = Buffer.from(expected.toLowerCase(), 'utf8');
    if (suppliedBuf.length !== expectedBuf.length) return false;

    return crypto.timingSafeEqual(suppliedBuf, expectedBuf);
}
