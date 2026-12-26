const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const adapterSrc = fs.readFileSync(path.join(root, 'supabase-adapter.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(root, 'index_v5.js'), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name} -> ${err.stack || err.message}`);
    failed++;
  }
}

function makeStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    get length() { return map.size; },
    key: (i) => Array.from(map.keys())[i] || null,
    getItem: (k) => map.has(k) ? map.get(k) : null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
    _map: map
  };
}

(async () => {
  await test('SupabaseDB.signOut() synchronously clears sb-*-auth-token keys even before async completes', async () => {
    const ls = makeStorage({
      'sb-ynlkftlvksptaxtpmhkg-auth-token': '{"access_token":"xyz"}',
      'keep_unrelated': 'ok'
    });
    const ss = makeStorage({ 'sb-test-auth-token': 'abc' });
    const mockClient = { auth: { signOut: async () => ({ error: null }) } };
    const sandbox = {
      console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
      localStorage: ls, sessionStorage: ss,
      window: { createClient: () => mockClient, isDemoMode: () => false, isViewOnlyUser: () => false }
    };
    vm.runInNewContext(adapterSrc, sandbox);
    const res = await sandbox.window.SupabaseDB.signOut();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(ls.getItem('sb-ynlkftlvksptaxtpmhkg-auth-token'), null);
    assert.strictEqual(ss.getItem('sb-test-auth-token'), null);
    assert.strictEqual(ls.getItem('keep_unrelated'), 'ok');
  });

  await test('getPersistentAuthSession returns null after explicit logout or lock', () => {
    const start = indexSrc.indexOf('window.getPersistentAuthSession = function()');
    const end = indexSrc.indexOf('window.clearPersistentAuthSession = function');
    const ls = makeStorage({
      explicitly_logged_out: 'true',
      aaryan_auth_session: JSON.stringify({ authenticated: true, email: 'test@example.com', lastActive: Date.now() })
    });
    const ss = makeStorage();
    const sandbox = { Date, JSON, console, parseInt, Math, localStorage: ls, sessionStorage: ss, window: {} };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    assert.strictEqual(sandbox.window.getPersistentAuthSession(), null);

    ls.removeItem('explicitly_logged_out');
    ls.setItem('app_locked', 'true');
    assert.strictEqual(sandbox.window.getPersistentAuthSession(), null);
  });

  await test('enforceCurrentUserAuthorization immediately kicks out suspended/revoked accounts and live-updates role', () => {
    const start = indexSrc.indexOf('window.enforceCurrentUserAuthorization = function');
    const end = indexSrc.indexOf('// Safe helper to determine current user role');
    const ls = makeStorage({ aaryan_auth_session: JSON.stringify({ email: 'kandukurijagan7@gmail.com', role: 'admin' }) });
    const ss = makeStorage({ session_authenticated: 'true', current_user_email: 'kandukurijagan7@gmail.com', current_user_role: 'admin' });
    const logouts = [];
    let appliedRole = null;
    const sandbox = {
      isLocked: false, String, Array, JSON, localStorage: ls, sessionStorage: ss,
      showFloatingToast: () => {},
      window: {
        AUTHORIZED_LOGIN_EMAIL: 'kandukurijagan99@gmail.com',
        resolveAllowedUserRole: (r) => r === 'admin' ? 'admin' : 'customer',
        applyRolePermissions: (r) => { appliedRole = r; },
        triggerUserLogout: (b, reason) => logouts.push(reason)
      }
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);

    // Suspended -> immediate logout!
    const ok1 = sandbox.window.enforceCurrentUserAuthorization([{ email: 'kandukurijagan7@gmail.com', role: 'customer', status: 'suspended' }]);
    assert.strictEqual(ok1, false);
    assert.deepStrictEqual(logouts, ['suspended']);

    // Revoked/deleted -> immediate logout!
    const ok2 = sandbox.window.enforceCurrentUserAuthorization([]);
    assert.strictEqual(ok2, false);
    assert.deepStrictEqual(logouts, ['suspended', 'revoked']);

    // Role downgraded active -> live updates role without logout!
    const ok3 = sandbox.window.enforceCurrentUserAuthorization([{ email: 'kandukurijagan7@gmail.com', role: 'customer', status: 'active' }]);
    assert.strictEqual(ok3, true);
    assert.strictEqual(appliedRole, 'customer');
    assert.strictEqual(ss.getItem('current_user_role'), 'customer');
  });

  await test('index_v5.js blocks auto-login from last_logged_in_email, handles SIGNED_OUT, checks explicitly_logged_out, and verifies Supabase JWT on reload', () => {
    assert(!indexSrc.includes('Auto-upgrading active authorized user from cloud:'));
    assert(indexSrc.includes('localStorage.setItem("explicitly_logged_out", "true")'));
    assert(indexSrc.includes("if (event === 'SIGNED_OUT')"));
    assert(indexSrc.includes('!isExplicitlyLoggedOut && !isAppLocked && !isTimedOut && !isManuallyLocked'));
    assert(indexSrc.includes('No active Supabase Auth session on reload. Requiring login.'));
    assert(indexSrc.includes('window.enforceCurrentUserAuthorization(setRes.settings.authorizedUsers)'));
    assert(indexSrc.includes('window.enforceCurrentUserAuthorization(stData.authorizedUsers)'));
  });

  await test('Fresh Google OAuth sign-in succeeds EVEN when app_locked=true was left over from logout (hash already stripped)', async () => {
    const start = indexSrc.indexOf('window.initSupabaseAuthListener = function()');
    const end = indexSrc.indexOf('window.handleGoogleCredentialResponse = function');
    const ls = makeStorage({ app_locked: 'true', oauth_login_pending: 'true' });
    const ss = makeStorage({ oauth_login_pending: 'true' });
    let authorized = null;
    let authCallback = null;
    const sandbox = {
      isLocked: true, String, Boolean, console,
      localStorage: ls, sessionStorage: ss,
      window: {
        _wasOAuthCallback: false,
        location: { hash: '', search: '' },
        AUTHORIZED_LOGIN_EMAIL: 'kandukurijagan99@gmail.com',
        isUserSuspendedByAdmin: () => false,
        verifyAndAuthorizeUser: async (em, nm) => { authorized = { em, nm }; },
        SupabaseDB: {
          onAuthStateChange: (cb) => { authCallback = cb; },
          getSession: async () => ({ session: { user: { email: 'kandukurijagan99@gmail.com', user_metadata: { name: 'Jagan' }, is_anonymous: false } } }),
          checkAuthorizedUser: async () => ({ ok: true, authorized: true, email: 'kandukurijagan99@gmail.com', role: 'super_admin' }),
          signOut: async () => ({ ok: true })
        }
      }
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    sandbox.window.initSupabaseAuthListener();
    await new Promise(r => setTimeout(r, 20));
    assert(authorized && authorized.em === 'kandukurijagan99@gmail.com', 'OAuth sign-in after logout must unlock!');
    assert.strictEqual(ls.getItem('oauth_login_pending'), null);
    assert.strictEqual(ls.getItem('app_locked'), null);
  });

  console.log(`\n=== STRICT AUTH SESSION VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();
