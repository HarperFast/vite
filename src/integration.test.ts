/**
 * Integration tests: the plugin running inside a real, ephemeral Harper instance.
 *
 * @harperfast/integration-testing owns the Harper lifecycle — it allocates a loopback address, creates a
 * temporary install, copies the test-fixture in as a component, starts Harper, and tears it all down per
 * suite. We just drive HTTP and assert behavior.
 *
 * Both modes run from the *same* fixture: the plugin picks the Vite dev server (HMR) vs. the hybrid
 * production build from `DEV_MODE` (which `harper dev` sets), so the development suite starts Harper with
 * `DEV_MODE=true` and the production suite without it.
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type StartedHarperTestContext } from '@harperfast/integration-testing';

// The HMR WebSocket path — must match `HMR_PATH` in src/development.ts. Kept as a literal (NOT imported from
// the plugin source) on purpose: this out-of-process driver must not pull the plugin's module graph — which
// `import { databases } from 'harper'` and so eagerly loads Harper's internals — into the test runner's own
// process, where it throws outside a configured Harper. If the two ever diverge, the WS test below fails loudly.
const HMR_PATH = '/@harper-vite-hmr';

// On macOS the framework's default install dir lives under `tmpdir()` → `/var/folders/…`, where `/var` is a
// symlink to `/private/var`. That mismatch breaks the plugin's production build (Vite realpaths the
// `index.html` input → `/var` vs `/private/var` → an illegal relative chunk name) and makes the dev server
// hang under the realpath form. A canonical dir under $HOME avoids it — and Harper's rootPath validation
// forbids `.`, so the directory name has no dot. On Linux/CI `tmpdir()` is already canonical; leave it be.
const scratchParent =
	platform() === 'darwin' ? join(realpathSync(homedir()), 'harper-integration-test') : realpathSync(tmpdir());
if (platform() === 'darwin') {
	mkdirSync(scratchParent, { recursive: true });
	process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR ??= scratchParent;
}

const fixtureDir = join(import.meta.dirname, '..', 'test-fixture');

// Harper's `exports` map blocks the framework's `require.resolve('harper/dist/bin/harper.js')`
// auto-resolution, so point it at the CLI entry directly (the same script `node_modules/.bin/harper` runs).
const harperBinPath = join(import.meta.dirname, '..', 'node_modules', 'harper', 'dist', 'bin', 'harper.js');

// `setupHarperWithFixture` copies the fixture into `<dataRootDir>/components/<basename>`; that copy — not
// the repo's source tree — is what the running plugin builds from and what we edit to test rebuilds.
const componentDir = (ctx: StartedHarperTestContext) =>
	join(ctx.harper.dataRootDir, 'components', basename(fixtureDir));

// Browsers send `Accept: text/html` for navigations; the plugin serves the HTML document only for such
// requests, so non-browser clients (and the app's own `fetch` calls) still reach the Harper API.
const htmlHeaders = { Accept: 'text/html' };

/** Poll the document until it contains `text` (or time out). The production build runs at startup — Harper
 * reports "successfully started" before it finishes — so requests must wait for the first build to land. */
async function waitForHtml(url: string, text: string, attempts = 60): Promise<string> {
	for (let i = 0; i < attempts; i++) {
		const html = await (await fetch(url, { headers: htmlHeaders })).text().catch(() => '');
		if (html.includes(text)) return html;
		await sleep(1000);
	}
	throw new Error(`timed out waiting for ${JSON.stringify(text)} at ${url}`);
}

/** GET `path` with exactly these headers (`fetch` won't send a chosen `Host`); the status, or 101 for a WebSocket. */
function statusFor(baseURL: string, path: string, headers: Record<string, string>): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(new URL(path, baseURL), { headers }, (response) => {
			response.resume();
			resolve(response.statusCode);
		});
		request.on('upgrade', (response, socket) => {
			socket.destroy();
			resolve(response.statusCode);
		});
		request.on('error', reject);
		request.end();
	});
}

const customHost = 'app.example.com:9926';
// Harper 5.5.0-beta.1 and the releases before it give the session cookies of both the same name.
const namesake = 'http://app-example.com:9926';
// Harper sets a cookie with one of these names for `customHost`; which one depends on its version
const cookieName = 'app.example.com%3A9926-hdb-session';
const earlierCookieName = 'app_example.com:9926-hdb-session';
const noReferrerForm = { 'Origin': 'null', 'Sec-Fetch-Site': 'same-origin' };

const upgradeHeaders = {
	'Connection': 'Upgrade',
	'Upgrade': 'websocket',
	'Sec-WebSocket-Version': '13',
	'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
	// Vite asks a `vite-hmr` socket that has an `Origin` for a token of its own; a ping only has to pass the gate
	'Sec-WebSocket-Protocol': 'vite-ping',
};

/** The answers must not depend on whether Harper's own authentication or the plugin's handler runs first. */
function credentialTests(ctx: StartedHarperTestContext) {
	const localhost = 'localhost:9926';
	for (const [name, headers, trusted] of [
		['a separate dev server on localhost', { Host: localhost, Origin: 'http://localhost:5173' }, true],
		['another origin', { Host: localhost, Origin: 'https://app.example.com' }, false],
		['a page with a no-referrer policy on localhost', { Host: localhost, ...noReferrerForm }, true],
		[
			'a page with a no-referrer policy on another port',
			{ 'Host': localhost, ...noReferrerForm, 'Sec-Fetch-Site': 'same-site' },
			false,
		],
		['a custom hostname', { Host: customHost }, false],
	] as Array<[string, Record<string, string>, boolean]>) {
		test(`${name} ${trusted ? 'needs no' : 'needs'} credentials`, async () => {
			strictEqual(await statusFor(ctx.harper.httpURL, '/@vite/client', headers), trusted ? 200 : 401, 'HTTP');
			const upgrade = await statusFor(ctx.harper.httpURL, HMR_PATH, { ...headers, ...upgradeHeaders });
			strictEqual(upgrade, trusted ? 101 : 401, 'HMR WebSocket');
		});
	}
}

function sessionCookieOf(response: Response): string {
	const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
	ok(cookie.includes('hdb-session='), 'the response sets a session cookie');
	return cookie;
}

async function logIn(ctx: StartedHarperTestContext, origin: string): Promise<string> {
	const login = await fetch(ctx.harper.operationsAPIURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Origin': origin },
		body: JSON.stringify({ operation: 'login', ...ctx.harper.admin }),
	});
	return sessionCookieOf(login);
}

async function logOut(ctx: StartedHarperTestContext, origin: string, cookie: string): Promise<void> {
	const logout = await fetch(ctx.harper.operationsAPIURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Origin': origin, 'Cookie': cookie },
		body: JSON.stringify({ operation: 'logout' }),
	});
	strictEqual(logout.status, 200, 'logging out');
}

const sessionIdOf = (cookie: string) => cookie.slice(cookie.indexOf('=') + 1);

suite('harper dev: server-renders with HMR over HTTP, and falls through to Harper resources', () => {
	// `setupHarperWithFixture` populates `ctx.harper` in place; it's fully set by the time any test runs.
	const ctx = {} as StartedHarperTestContext;
	// `DEV_MODE=true` is what `harper dev` sets; it switches the plugin to the Vite dev server (HMR).
	before(() => setupHarperWithFixture(ctx, fixtureDir, { harperBinPath, env: { DEV_MODE: 'true' } }));
	after(() => teardownHarper(ctx));

	test('HTML navigations are server-rendered, with the Vite HMR client injected', async () => {
		// A request from localhost needs no credentials, so it passes the dev server's auth guard.
		const page = await fetch(ctx.harper.httpURL, { headers: htmlHeaders });
		strictEqual(page.status, 200);
		const html = await page.text();
		ok(html.includes('Hello from Vite!'), 'page is server-rendered');
		ok(html.includes('/@vite/client'), 'Vite HMR client is present in dev');
	});

	test('requests the Vite app does not serve fall through to Harper resources', async () => {
		const api = await fetch(`${ctx.harper.httpURL}/Build`, { headers: { Accept: 'application/json' } });
		strictEqual(api.status, 200, 'Harper resource reachable through fall-through');
	});

	test('the HMR WebSocket connects through Harper’s own port behind the auth gate', async () => {
		// The HMR socket is served on Harper's port at the plugin's dedicated path — not Vite's default
		// standalone port. Loopback is auto-authorized (authorizeLocal), so the plugin's upgrade gate forwards
		// the upgrade to Vite, which completes the `vite-hmr` handshake. A successful open exercises the whole
		// real chain end to end: Harper's upgrade routing → the super_user gate → the Vite bridge → handshake.
		const wsURL = ctx.harper.httpURL.replace(/^http/, 'ws') + HMR_PATH;
		const outcome = await new Promise<string>((resolve) => {
			const ws = new WebSocket(wsURL, 'vite-hmr');
			const done = (r: string) => {
				try {
					ws.close();
				} catch {}
				resolve(r);
			};
			ws.addEventListener('open', () => done('open'));
			ws.addEventListener('error', () => done('error'));
			setTimeout(() => done('timeout'), 10_000);
		});
		strictEqual(outcome, 'open', 'the gated HMR WebSocket upgrade is authorized and the handshake completes');
	});

	credentialTests(ctx);

	test('the HMR WebSocket accepts the session cookie Harper set for its own origin only', async () => {
		const Origin = `http://${customHost}`;
		const id = sessionIdOf(await logIn(ctx, Origin));
		for (const name of [cookieName, earlierCookieName]) {
			const headers = { ...upgradeHeaders, Host: customHost, Cookie: `${name}=${id}` };
			const upgrade = (origin: string) => statusFor(ctx.harper.httpURL, HMR_PATH, { ...headers, Origin: origin });
			strictEqual(await upgrade(Origin), 101, `${name}: its own origin`);
			strictEqual(await upgrade('http://other.example.com'), 401, `${name}: another origin`);
			strictEqual(await upgrade(namesake), 401, `${name}: an origin that differs only in punctuation`);
		}
		const headers = { ...upgradeHeaders, Host: customHost, Origin: 'null', Cookie: `null-hdb-session=${id}` };
		strictEqual(await statusFor(ctx.harper.httpURL, HMR_PATH, headers), 401, 'an opaque origin has none');
	});

	test('the HMR WebSocket chooses between two session cookies as Harper does', async () => {
		const Origin = `http://${customHost}`;
		const live = sessionIdOf(await logIn(ctx, Origin));
		const signedOut = await logIn(ctx, Origin);
		await logOut(ctx, Origin, signedOut);
		const visit = await fetch(`${ctx.harper.httpURL}/Visits/`, { method: 'POST', body: '{}' });
		for (const [first, id, sameName, earlierName] of [
			['is left over from another Harper on this host and port', 'none', 101, 101],
			['was signed out', sessionIdOf(signedOut), 401, 401],
			['never had a user', sessionIdOf(sessionCookieOf(visit)), 101, 401],
		] as Array<[string, string, number, number]>) {
			const upgrade = (secondName: string) => {
				const Cookie = `${cookieName}=${id}; ${secondName}=${live}`;
				return statusFor(ctx.harper.httpURL, HMR_PATH, { ...upgradeHeaders, Host: customHost, Origin, Cookie });
			};
			strictEqual(await upgrade(cookieName), sameName, `the first ${first}`);
			strictEqual(await upgrade(earlierCookieName), earlierName, `the first ${first}, the second has the earlier name`);
		}
	});
});

/**
 * Derive a variant of the fixture — the same app, with a part of the component config replaced — in a scratch
 * directory. Harper v5's module loader realpath-checks every import against the application directory and rejects
 * symlinks, so this has to be a physical copy, `node_modules` included.
 */
function makeFixtureVariant(part: RegExp, replacement = ''): string {
	const dir = mkdtempSync(join(scratchParent, 'fixture-variant-'));
	cpSync(fixtureDir, dir, { recursive: true });
	const config = readFileSync(join(fixtureDir, 'config.yaml'), 'utf8');
	ok(part.test(config), `the fixture's config has ${part}`);
	writeFileSync(join(dir, 'config.yaml'), config.replace(part, replacement));
	return dir;
}

suite('harper dev without `static`: Harper authenticates a request before the plugin sees it', () => {
	const ctx = {} as StartedHarperTestContext;
	let variantDir: string;
	before(async () => {
		// `static` asks to run before authentication, which puts the plugin's own handler ahead of it as well
		variantDir = makeFixtureVariant(/^static:[^]*/m);
		await setupHarperWithFixture(ctx, variantDir, { harperBinPath, env: { DEV_MODE: 'true' } });
	});
	after(async () => {
		await teardownHarper(ctx);
		if (variantDir) rmSync(variantDir, { recursive: true, force: true });
	});

	credentialTests(ctx);

	test('a session Harper resolved is accepted on a custom hostname, from its own origin only', async () => {
		const Origin = `http://${customHost}`;
		const Cookie = await logIn(ctx, Origin);
		const get = (headers: Record<string, string>) =>
			statusFor(ctx.harper.httpURL, '/@vite/client', { Host: customHost, ...headers });
		strictEqual(await get({ Cookie }), 200, 'no Origin, as when a page is opened');
		strictEqual(await get({ Cookie, Origin }), 200, 'its own origin');
		strictEqual(await get({ Cookie, Origin: 'http://other.example.com' }), 401, 'another origin');
		strictEqual(await get({ Cookie, Origin: namesake }), 401, 'an origin that differs only in punctuation');
		strictEqual(await get({ Cookie, ...noReferrerForm }), 200, 'its own page with a no-referrer policy');
		strictEqual(await get({ Cookie, ...noReferrerForm, 'Sec-Fetch-Site': 'cross-site' }), 401, 'an opaque origin');
		const shared = `null-hdb-session=${sessionIdOf(Cookie)}`;
		strictEqual(await get({ Cookie: shared, Origin: 'null' }), 401, 'a cookie named null');
		strictEqual(await get({ Cookie: Cookie.replace(/=.*/, '=none') }), 401, 'a session that does not exist');
	});

	test('a token Harper verified is accepted on a custom hostname', async () => {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ operation: 'create_authentication_tokens', ...ctx.harper.admin }),
		});
		const { operation_token: token } = await response.json();
		const get = (Authorization: string) =>
			statusFor(ctx.harper.httpURL, '/@vite/client', { Host: customHost, Authorization });
		strictEqual(await get(`Bearer ${token}`), 200);
		strictEqual(await get('Bearer invalid'), 401, 'a token that is not valid');
		strictEqual(await get('Unknown'), 401, 'a scheme Harper does not know');
	});
});

suite('harper dev with `authorizeLocal: false` in Harper’s config', () => {
	const ctx = {} as StartedHarperTestContext;
	const config = { authentication: { authorizeLocal: false } };
	let variantDir: string;
	before(async () => {
		// an app's `.env` must not turn it back on
		variantDir = makeFixtureVariant(/^/, "loadEnv:\n  files: '.env'\n\n");
		writeFileSync(join(variantDir, '.env'), 'AUTHENTICATION_AUTHORIZELOCAL=true\n');
		await setupHarperWithFixture(ctx, variantDir, { harperBinPath, env: { DEV_MODE: 'true' }, config });
	});
	after(async () => {
		await teardownHarper(ctx);
		if (variantDir) rmSync(variantDir, { recursive: true, force: true });
	});

	test('localhost needs credentials as well', async () => {
		const { username, password } = ctx.harper.admin;
		const Host = 'localhost:9926';
		const Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
		strictEqual(await statusFor(ctx.harper.httpURL, '/@vite/client', { Host }), 401, 'HTTP');
		strictEqual(await statusFor(ctx.harper.httpURL, '/@vite/client', { Host, Authorization }), 200, 'HTTP');
		strictEqual(await statusFor(ctx.harper.httpURL, HMR_PATH, { ...upgradeHeaders, Host }), 401, 'HMR WebSocket');
		const upgrade = await statusFor(ctx.harper.httpURL, HMR_PATH, { ...upgradeHeaders, Host, Authorization });
		strictEqual(upgrade, 101, 'HMR WebSocket');
	});
});

suite('harper dev (SPA): serves the app shell for navigations and falls through for everything else', () => {
	const ctx = {} as StartedHarperTestContext;
	let spaFixtureDir: string;
	before(async () => {
		spaFixtureDir = makeFixtureVariant(/^[ \t]*ssr:.*\n/m);
		await setupHarperWithFixture(ctx, spaFixtureDir, { harperBinPath, env: { DEV_MODE: 'true' } });
	});
	after(async () => {
		await teardownHarper(ctx);
		if (spaFixtureDir) rmSync(spaFixtureDir, { recursive: true, force: true });
	});

	test('HTML navigations get the app shell with the Vite HMR client injected', async () => {
		const page = await fetch(ctx.harper.httpURL, { headers: htmlHeaders });
		strictEqual(page.status, 200);
		const html = await page.text();
		ok(html.includes('<div id="app">'), 'the app shell is served');
		ok(html.includes('/@vite/client'), 'the shell went through transformIndexHtml');
	});

	test('deep links get the shell too, so client-side routes survive a reload', async () => {
		const page = await fetch(`${ctx.harper.httpURL}/some/client/route`, { headers: htmlHeaders });
		strictEqual(page.status, 200);
		ok((await page.text()).includes('/@vite/client'), 'an unknown path still gets the shell');
	});

	test('Harper resources stay reachable while the dev server is running', async () => {
		// Regression guard: under `appType: 'spa'` Vite appends its own 404 middleware, which *ends* every
		// request it did not serve instead of passing it on — so every Harper resource 404'd under `harper dev`.
		const api = await fetch(`${ctx.harper.httpURL}/Build`, { headers: { Accept: 'application/json' } });
		strictEqual(api.status, 200, 'a Harper resource is reachable through fall-through');
	});

	test('a wildcard Accept reaches the API instead of being answered with the shell', async () => {
		// Regression guard: `fetch()` sends a wildcard Accept by default, and Vite's SPA fallback treats that
		// as a navigation — so an app's own API calls silently received the HTML shell instead of JSON.
		const api = await fetch(`${ctx.harper.httpURL}/Build`);
		strictEqual(api.status, 200);
		ok(api.headers.get('content-type')?.includes('json'), 'the API answered, not the HTML shell');
		strictEqual(typeof (await api.json()).answer, 'number');
	});
});

suite('harper run: builds and server-renders the production output (no HMR)', () => {
	const ctx = {} as StartedHarperTestContext;
	before(async () => {
		await setupHarperWithFixture(ctx, fixtureDir, { harperBinPath });
		// Block until the startup build has produced the SSR render, so every test below sees a built app.
		await waitForHtml(ctx.harper.httpURL, 'Hello from Vite!');
	});
	after(() => teardownHarper(ctx));

	test('server-renders from the built SSR bundle, without the HMR client', async () => {
		const page = await fetch(ctx.harper.httpURL, { headers: htmlHeaders });
		strictEqual(page.status, 200);
		const html = await page.text();
		ok(html.includes('Hello from Vite!'), 'page is server-rendered from the production build');
		ok(!html.includes('/@vite/client'), 'no HMR client in production');
		ok(!html.includes('<!--ssr-outlet-->'), 'the SSR outlet was rendered, not served raw');
	});

	test("a hashed build asset is served by Harper's static plugin", async () => {
		// The whole point of the parallel-static design: the plugin renders HTML, `static` serves the assets.
		const html = await (await fetch(ctx.harper.httpURL, { headers: htmlHeaders })).text();
		const assetUrl = html.match(/\/assets\/[^"']+\.(?:js|css)/)?.[0];
		ok(assetUrl, 'rendered HTML references a built asset');
		const asset = await fetch(`${ctx.harper.httpURL}${assetUrl}`);
		strictEqual(asset.status, 200, 'the static plugin serves the built asset');
	});

	test('the client build output exists', () => {
		ok(existsSync(join(componentDir(ctx), 'dist')), 'client build output exists');
	});

	test('editing a watched source file triggers a rebuild that updates the served output', async () => {
		// Edit the ephemeral component copy (teardown discards it) rather than the repo's source.
		const appFile = join(componentDir(ctx), 'src', 'App.tsx');
		const original = readFileSync(appFile, 'utf8');
		writeFileSync(appFile, original.replace('Hello from Vite!', 'Hello from Rebuild!'));

		// waitForHtml throws (failing the test) if the change never gets picked up.
		await waitForHtml(ctx.harper.httpURL, 'Hello from Rebuild!');
	});
});
