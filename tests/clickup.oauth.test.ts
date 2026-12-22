import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import {
    buildClickUpAuthorizeUrl,
    exchangeClickUpCode,
    getClickUpRoleLabel,
    verifyClickUpWebhookSignature
} from '../src/modules/oauth/providers/clickup.provider.js';
import {
    createOAuthRouter,
    sanitizeReturnUrl,
    safeJsonForScript,
    timingSafeStringEqual,
    validateWebhookUrl
} from '../src/modules/oauth/oauth.route.js';

function jsonResponse(body: any, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

test('buildClickUpAuthorizeUrl builds valid ClickUp OAuth URL without scope param', () => {
    const url = buildClickUpAuthorizeUrl(
        'cu_client_123',
        'https://admin.cortexco.in/api/oauth/clickup/callback',
        'state_abc'
    );
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://app.clickup.com/api');
    assert.equal(parsed.searchParams.get('client_id'), 'cu_client_123');
    assert.equal(parsed.searchParams.get('redirect_uri'), 'https://admin.cortexco.in/api/oauth/clickup/callback');
    assert.equal(parsed.searchParams.get('state'), 'state_abc');
    assert.equal(parsed.searchParams.has('scope'), false);
});

test('getClickUpRoleLabel maps ClickUp numeric roles accurately', () => {
    assert.equal(getClickUpRoleLabel(1), 'owner');
    assert.equal(getClickUpRoleLabel(2), 'admin');
    assert.equal(getClickUpRoleLabel(3), 'member');
    assert.equal(getClickUpRoleLabel(4), 'guest');
    assert.equal(getClickUpRoleLabel(null), 'unknown');
});

test('exchangeClickUpCode exchanges code, reads user email, and detects workspace owner', async () => {
    const calls: Array<{ url: string; method: string; auth?: string | undefined }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method || 'GET';
        const headers = (init?.headers || {}) as Record<string, string>;
        calls.push({ url, method, auth: headers.Authorization });

        if (url === 'https://api.clickup.com/api/v2/oauth/token') {
            const parsed = JSON.parse(String(init?.body || '{}'));
            assert.equal(parsed.client_id, 'cid_1');
            assert.equal(parsed.client_secret, 'csec_1');
            assert.equal(parsed.code, 'code_1');
            return jsonResponse({ access_token: 'cu_access_tok_999' });
        }

        if (url === 'https://api.clickup.com/api/v2/user') {
            return jsonResponse({
                user: {
                    id: 4242,
                    username: 'Arjun',
                    email: 'arjun@cortexco.in'
                }
            });
        }

        if (url === 'https://api.clickup.com/api/v2/team') {
            return jsonResponse({
                teams: [
                    {
                        id: '900123',
                        name: 'Cortex Engineering',
                        members: [
                            {
                                user: {
                                    id: 4242,
                                    username: 'Arjun',
                                    email: 'arjun@cortexco.in',
                                    role: 1
                                }
                            }
                        ]
                    }
                ]
            });
        }

        throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const res = await exchangeClickUpCode({
        clientId: 'cid_1',
        clientSecret: 'csec_1',
        code: 'code_1',
        fetchFn: mockFetch
    });

    assert.equal(calls.length, 3);
    assert.equal(res.accessToken, 'cu_access_tok_999');
    assert.equal(res.refreshToken, null);
    assert.equal(res.expiresAt, null);
    assert.equal(res.accountId, '4242');
    assert.equal(res.accountName, 'Arjun (Cortex Engineering)');
    assert.equal(res.accountEmail, 'arjun@cortexco.in');
    assert.equal(res.metadata.teamId, '900123');
    assert.equal(res.metadata.teamName, 'Cortex Engineering');
    assert.equal(res.metadata.role, 1);
    assert.equal(res.metadata.isWorkspaceAdmin, true);
    assert.ok(res.scopes.includes('user:email'));
    assert.ok(res.scopes.includes('webhooks:write'));
    assert.ok(res.scopes.includes('role:owner'));
});

test('exchangeClickUpCode falls back to /team member email if /user fails and detects non-admin member', async () => {
    const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === 'https://api.clickup.com/api/v2/oauth/token') {
            return jsonResponse({ access_token: 'cu_tok_member' });
        }
        if (url === 'https://api.clickup.com/api/v2/user') {
            return jsonResponse({ err: 'Temporary error' }, 500);
        }
        if (url === 'https://api.clickup.com/api/v2/team') {
            return jsonResponse({
                teams: [
                    {
                        id: 'team_77',
                        name: 'Acme Workspace',
                        members: [
                            {
                                user: {
                                    id: 777,
                                    username: 'MemberUser',
                                    email: 'member@acme.com',
                                    role: 3
                                }
                            }
                        ]
                    }
                ]
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await exchangeClickUpCode({
        clientId: 'cid',
        clientSecret: 'csec',
        code: 'code',
        fetchFn: mockFetch
    });

    assert.equal(res.accountId, 'team_77');
    assert.equal(res.accountEmail, 'member@acme.com');
    assert.equal(res.accountName, 'MemberUser (Acme Workspace)');
    assert.equal(res.metadata.isWorkspaceAdmin, false);
    assert.equal(res.metadata.role, 3);
    assert.equal(res.scopes.includes('webhooks:write'), false);
    assert.ok(res.scopes.includes('role:member'));
});

test('exchangeClickUpCode surfaces ClickUp ECODE error on invalid code', async () => {
    const mockFetch: typeof fetch = async () =>
        jsonResponse({ err: 'Code already used', ECODE: 'OAUTH_004' }, 400);

    await assert.rejects(
        () =>
            exchangeClickUpCode({
                clientId: 'cid',
                clientSecret: 'csec',
                code: 'bad_code',
                fetchFn: mockFetch
            }),
        /Code already used \(OAUTH_004\)/
    );
});

test('verifyClickUpWebhookSignature validates HMAC-SHA256 signature safely', () => {
    const secret = 'whsec_test_12345';
    const rawBody = Buffer.from('{"event":"taskUpdated","task_id":"abc123"}', 'utf8');
    const validSig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    assert.equal(verifyClickUpWebhookSignature(rawBody, validSig, secret), true);
    assert.equal(verifyClickUpWebhookSignature(rawBody, validSig.toUpperCase(), secret), true);
    assert.equal(verifyClickUpWebhookSignature(rawBody, '0000deadbeef', secret), false);
    assert.equal(verifyClickUpWebhookSignature(rawBody, undefined, secret), false);
    assert.equal(verifyClickUpWebhookSignature(Buffer.from('{"tampered":true}'), validSig, secret), false);
});

test('sanitizeReturnUrl blocks javascript:, data:, credentials-in-URL, and strips injected ticket params', () => {
    assert.equal(sanitizeReturnUrl('javascript:alert(1)'), 'http://localhost:5173');
    assert.equal(sanitizeReturnUrl('data:text/html,<script>alert(1)</script>'), 'http://localhost:5173');
    assert.equal(sanitizeReturnUrl('https://user:pass@evil.com/cb'), 'http://localhost:5173');
    assert.equal(sanitizeReturnUrl('//evil.com'), 'http://localhost:5173');
    assert.equal(
        sanitizeReturnUrl('https://app.client.io/oauth?tab=integrations&claim_ticket=forged&error=bad'),
        'https://app.client.io/oauth?tab=integrations'
    );
});

test('safeJsonForScript escapes </script> and HTML special chars to prevent reflected XSS', () => {
    const serialized = safeJsonForScript({ error: '</script><script>alert(1)</script>&' });
    assert.equal(serialized.includes('</script>'), false);
    assert.equal(serialized.includes('<'), false);
    assert.equal(serialized.includes('>'), false);
    assert.equal(serialized.includes('&'), false);
    assert.deepEqual(JSON.parse(serialized), { error: '</script><script>alert(1)</script>&' });
});

test('validateWebhookUrl enforces https or localhost http only', () => {
    assert.equal(validateWebhookUrl('https://client.example.com/webhooks/clickup/'), 'https://client.example.com/webhooks/clickup');
    assert.equal(validateWebhookUrl('http://localhost:4000/hook'), 'http://localhost:4000/hook');
    assert.equal(validateWebhookUrl('http://evil.example.com/hook'), null);
    assert.equal(validateWebhookUrl('javascript:alert(1)'), null);
});

test('timingSafeStringEqual handles equal, unequal, and mismatched-length strings', () => {
    assert.equal(timingSafeStringEqual('CORTEX-KEY-123', 'CORTEX-KEY-123'), true);
    assert.equal(timingSafeStringEqual('CORTEX-KEY-123', 'CORTEX-KEY-124'), false);
    assert.equal(timingSafeStringEqual('short', 'much-longer-string'), false);
});

test('E2E ClickUp OAuth HTTP flow: license check -> authorize -> callback (XSS-safe) -> single-use claim', async (t) => {
    const prevId = process.env.CLICKUP_CLIENT_ID;
    const prevSecret = process.env.CLICKUP_CLIENT_SECRET;
    process.env.CLICKUP_CLIENT_ID = 'cu_test_client_id';
    process.env.CLICKUP_CLIENT_SECRET = 'cu_test_client_secret';

    const originalFetch = globalThis.fetch;
    let dbCallCount = 0;
    const router = createOAuthRouter({
        queryFn: async (sql: string, params?: any[]) => {
            dbCallCount++;
            if (sql.includes('FROM licenses')) {
                const key = params?.[0];
                if (key === 'VALID-LIC-001') {
                    return [[{
                        id: 'lic_1',
                        client_id: 'client_1',
                        status: 'active',
                        expiry_date: new Date(Date.now() + 86_400_000).toISOString()
                    }]];
                }
                if (key === 'EXPIRED-LIC-002') {
                    return [[{
                        id: 'lic_2',
                        client_id: 'client_2',
                        status: 'active',
                        expiry_date: new Date(Date.now() - 86_400_000).toISOString()
                    }]];
                }
                return [[]];
            }
            if (sql.includes('INSERT INTO client_connectors') || sql.includes('UPDATE client_connectors')) {
                return [{ affectedRows: 1 }];
            }
            return [[]];
        }
    });

    const app = express();
    app.use(express.json());
    app.use('/api/oauth', router);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
        // 1. Expired license must be rejected (403) before reaching ClickUp
        const expiredRes = await originalFetch(`${baseUrl}/api/oauth/clickup/authorize?license_key=EXPIRED-LIC-002`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(3000)
        });
        assert.equal(expiredRes.status, 403);

        // 2. Valid license redirects (302) to ClickUp with state & without scope
        const authRes = await originalFetch(
            `${baseUrl}/api/oauth/clickup/authorize?license_key=VALID-LIC-001&return_url=${encodeURIComponent('https://client.example.com/cb')}`,
            { redirect: 'manual', signal: AbortSignal.timeout(3000) }
        );
        assert.equal(authRes.status, 302);
        const location = authRes.headers.get('location') || '';
        const clickupUrl = new URL(location);
        assert.equal(clickupUrl.origin + clickupUrl.pathname, 'https://app.clickup.com/api');
        assert.equal(clickupUrl.searchParams.get('client_id'), 'cu_test_client_id');
        assert.equal(clickupUrl.searchParams.has('scope'), false);
        const state = clickupUrl.searchParams.get('state') || '';
        assert.ok(state.length >= 32);

        // 3. Mock globalThis.fetch for ClickUp token/user/team calls during callback
        t.mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
            const url = String(input);
            if (url === 'https://api.clickup.com/api/v2/oauth/token') {
                return jsonResponse({ access_token: 'cu_live_tok_xyz' });
            }
            if (url === 'https://api.clickup.com/api/v2/user') {
                return jsonResponse({ user: { id: 901, username: 'Riya', email: 'riya@client.com' } });
            }
            if (url === 'https://api.clickup.com/api/v2/team') {
                return jsonResponse({
                    teams: [{
                        id: 'team_900',
                        name: 'Riya Workspace',
                        members: [{ user: { id: 901, username: 'Riya', email: 'riya@client.com', role: 2 } }]
                    }]
                });
            }
            return originalFetch(input, init);
        });

        const cbRes = await originalFetch(
            `${baseUrl}/api/oauth/clickup/callback?code=cu_auth_code_1&state=${encodeURIComponent(state)}`,
            { signal: AbortSignal.timeout(3000) }
        );
        assert.equal(cbRes.status, 200);
        assert.equal(cbRes.headers.get('x-frame-options'), 'DENY');
        assert.equal(cbRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer');
        assert.ok((cbRes.headers.get('content-security-policy') || '').includes("script-src 'nonce-"));

        const html = await cbRes.text();
        const ticketMatch = html.match(/cortex_ticket_[a-f0-9]+/);
        assert.ok(ticketMatch, 'Bridge HTML should contain a single-use claim ticket');
        const ticket = ticketMatch[0];

        // 4. Claim with mismatched license -> 403
        const badClaimRes = await originalFetch(`${baseUrl}/api/oauth/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket, license_key: 'OTHER-LIC' }),
            signal: AbortSignal.timeout(3000)
        });
        assert.equal(badClaimRes.status, 403);

        // 5. Claim with valid license -> 200 with ClickUp token & metadata
        const claimRes = await originalFetch(`${baseUrl}/api/oauth/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket, license_key: 'VALID-LIC-001' }),
            signal: AbortSignal.timeout(3000)
        });
        assert.equal(claimRes.status, 200);
        const claimJson = (await claimRes.json()) as any;
        assert.equal(claimJson.success, true);
        assert.equal(claimJson.provider, 'clickup');
        assert.equal(claimJson.accessToken, 'cu_live_tok_xyz');
        assert.equal(claimJson.accountEmail, 'riya@client.com');
        assert.equal(claimJson.teamId, 'team_900');
        assert.equal(claimJson.teamName, 'Riya Workspace');
        assert.equal(claimJson.metadata.isWorkspaceAdmin, true);

        // 6. Second claim of same ticket -> 404 (single-use burned!)
        const replayRes = await originalFetch(`${baseUrl}/api/oauth/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket, license_key: 'VALID-LIC-001' }),
            signal: AbortSignal.timeout(3000)
        });
        assert.equal(replayRes.status, 404);

        // 7. XSS payload in callback error param must be escaped & CSP-protected
        const xssRes = await originalFetch(
            `${baseUrl}/api/oauth/clickup/callback?error=${encodeURIComponent('</script><script>alert(1)</script>')}`,
            { signal: AbortSignal.timeout(3000) }
        );
        assert.equal(xssRes.status, 200);
        const xssHtml = await xssRes.text();
        assert.equal(xssHtml.includes('<script>alert(1)</script>'), false);
        assert.ok(xssHtml.includes('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.ok(dbCallCount >= 4);

        // 8. Verify exact OAuth scopes for GitHub, Slack, and Jira
        process.env.GITHUB_CLIENT_ID = 'gh_cid';
        process.env.SLACK_CLIENT_ID = 'sl_cid';
        process.env.JIRA_CLIENT_ID = 'jr_cid';

        const ghRes = await originalFetch(`${baseUrl}/api/oauth/github/authorize?license_key=VALID-LIC-001`, { redirect: 'manual' });
        assert.equal(ghRes.status, 302);
        assert.equal(new URL(ghRes.headers.get('location')!).searchParams.get('scope'), 'repo read:org user:email read:user');

        const slRes = await originalFetch(`${baseUrl}/api/oauth/slack/authorize?license_key=VALID-LIC-001`, { redirect: 'manual' });
        assert.equal(slRes.status, 302);
        assert.equal(
            new URL(slRes.headers.get('location')!).searchParams.get('scope'),
            'channels:read,channels:join,channels:history,groups:read,groups:history,users:read,users:read.email,team:read'
        );

        const jrRes = await originalFetch(`${baseUrl}/api/oauth/jira/authorize?license_key=VALID-LIC-001`, { redirect: 'manual' });
        assert.equal(jrRes.status, 302);
        assert.equal(
            new URL(jrRes.headers.get('location')!).searchParams.get('scope'),
            'read:jira-work read:jira-user manage:jira-webhook offline_access read:me'
        );
    } finally {
        server.closeAllConnections();
        server.close();
        process.env.CLICKUP_CLIENT_ID = prevId;
        process.env.CLICKUP_CLIENT_SECRET = prevSecret;
    }
});
