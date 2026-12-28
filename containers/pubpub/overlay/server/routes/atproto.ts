import { Router } from 'express';

import {
	getAtprotoAccountForUser,
	getCocoonConfig,
	isOrcidVerified,
	provisionCocoonForUser,
	resolveAvailableHandle,
	unlinkAtprotoAccount,
} from 'server/atproto/cocoon';
import { wrap } from 'server/wrap';

export const router = Router();

router.get(
	'/api/atproto/status',
	wrap(async (req, res) => {
		if (!req.user) {
			return res.status(401).json({ error: 'Authentication required' });
		}
		const user = req.user as any;
		const { configured, baseDomain } = getCocoonConfig();
		const account = await getAtprotoAccountForUser(user.id);
		const suggestedHandle = account
			? account.handle
			: await resolveAvailableHandle(user.firstName || '');

		return res.status(200).json({
			configured,
			pdsUrl: `https://bluesky.${baseDomain}`,
			account,
			suggestedHandle,
			orcidVerified: await isOrcidVerified(user.id),
			needsEmail: !user.email || String(user.email).endsWith('@orcid.org'),
		});
	}),
);

router.post(
	'/api/atproto/provision',
	wrap(async (req, res) => {
		if (!req.user) {
			return res.status(401).json({ error: 'Authentication required' });
		}
		const user = req.user as any;
		if (!req.body?.consent) {
			return res.status(400).json({ error: 'Please confirm public profile consent before continuing.' });
		}
		const password = typeof req.body?.password === 'string' ? req.body.password : '';
		if (password.length < 8) {
			return res.status(400).json({ error: 'Password must be at least 8 characters.' });
		}

		const preferredLabel =
			typeof req.body?.handle === 'string' ? req.body.handle.replace(/\.openscience\.ph$/i, '') : undefined;
		const email = typeof req.body?.email === 'string' ? req.body.email.trim() : undefined;

		try {
			const account = await provisionCocoonForUser(user, password, { email, preferredLabel });
			return res.status(200).json({
				did: account.did,
				handle: account.handle,
				status: account.status,
				pdsUrl: 'https://bluesky.openscience.ph',
			});
		} catch (err: any) {
			return res.status(400).json({ error: err?.message || 'Provisioning failed' });
		}
	}),
);

router.post(
	'/api/atproto/unlink',
	wrap(async (req, res) => {
		if (!req.user) {
			return res.status(401).json({ error: 'Authentication required' });
		}
		await unlinkAtprotoAccount((req.user as any).id);
		return res.status(200).json({ ok: true });
	}),
);

router.get(
	'/atproto/claim',
	wrap(async (req, res) => {
		if (!req.user) {
			return res.redirect('/auth/orcid?returnTo=/atproto/claim');
		}
		const user = req.user as any;
		const account = await getAtprotoAccountForUser(user.id);
		const orcidVerified = await isOrcidVerified(user.id);
		const suggestedHandle = account
			? account.handle
			: await resolveAvailableHandle(user.firstName || '');
		const needsEmail = !user.email || String(user.email).endsWith('@orcid.org');
		const suggestedLabel = suggestedHandle.replace(/\.openscience\.ph$/i, '');

		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		return res.status(200).send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenScience.ph Bluesky Handle</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0a192f; color: #f8fafc; margin: 0; padding: 24px 14px; }
    .card { max-width: 520px; margin: 0 auto; background: #112240; border: 1px solid #233554; border-radius: 12px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 21px; }
    p, li { color: #cbd5e1; line-height: 1.5; font-size: 14px; }
    label { display: block; margin-top: 14px; font-size: 13px; color: #94a3b8; }
    input[type="text"], input[type="email"], input[type="password"] { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0a192f; color: #f8fafc; font-size: 15px; }
    .consent { display: flex; gap: 10px; align-items: flex-start; margin-top: 16px; font-size: 13px; color: #cbd5e1; }
    .consent input { margin-top: 3px; }
    button { margin-top: 18px; width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #0284c7; color: #fff; font-weight: 600; font-size: 15px; cursor: pointer; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .box { margin-top: 16px; padding: 14px; border-radius: 8px; background: #0a192f; border: 1px solid #1e293b; font-size: 13px; }
    .err { color: #fca5a5; margin-top: 12px; font-size: 13px; }
    code { color: #38bdf8; word-break: break-all; }
    ol { padding-left: 18px; margin: 10px 0 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>OpenScience.ph Bluesky Identity</h1>
    <p>Signed in as <strong>${String(user.fullName || user.email).replace(/</g, '&lt;')}</strong>${orcidVerified && user.orcid ? ` (Verified ORCID: <code>${user.orcid}</code>)` : ''}.</p>
    ${
		account && account.status === 'profile_synced'
			? `<div class="box">
          <strong>Your Bluesky account is active:</strong><br/><br/>
          Handle: <code>@${account.handle}</code><br/>
          Custom PDS URL: <code>https://bluesky.openscience.ph</code><br/><br/>
          <strong>Sign in on the Bluesky mobile app (or bsky.app):</strong>
          <ol>
            <li>Open <strong>Bluesky</strong> → tap <strong>Sign in</strong>.</li>
            <li>Tap <strong>Hosting provider</strong> → choose <strong>Custom</strong> → enter <code>https://bluesky.openscience.ph</code>.</li>
            <li>Enter <code>@${account.handle}</code> and your Bluesky password (or tap <strong>Forgot Password</strong> to reset via email).</li>
          </ol>
        </div>`
			: `<form id="claimForm">
          ${
				account
					? `<div class="box">Account <code>@${account.handle}</code> was created, but profile sync did not finish. Enter your Bluesky password below to retry syncing your ORCID profile.</div>`
					: `<label>Handle (3–18 chars: <code>@name.openscience.ph</code>)
            <input type="text" name="handle" value="${suggestedLabel}" required minlength="3" maxlength="18" pattern="[a-z0-9-]+" />
          </label>
          ${
				needsEmail
					? `<label>Email Address (required for Bluesky password resets)
              <input name="email" type="email" required placeholder="you@university.edu" />
            </label>`
					: ''
			}`
			}
          <label>${account ? 'Confirm Bluesky Password' : 'Set Bluesky Password (min 8 chars)'}
            <input name="password" type="password" required minlength="8" />
          </label>
          <label class="consent">
            <input type="checkbox" name="consent" value="true" required />
            <span>I agree to publish my name${orcidVerified ? ', verified ORCID iD, and ORCID affiliation' : ''} publicly on OpenScience.ph's Bluesky PDS (<code>bluesky.openscience.ph</code>).</span>
          </label>
          <button type="submit">${account ? 'Retry Profile Sync' : 'Create My @openscience.ph Bluesky Account'}</button>
          <div id="err" class="err"></div>
        </form>
        <script>
          document.getElementById('claimForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const btn = e.target.querySelector('button');
            const err = document.getElementById('err');
            err.textContent = '';
            btn.disabled = true;
            const fd = new FormData(e.target);
            const payload = Object.fromEntries(fd.entries());
            payload.consent = Boolean(fd.get('consent'));
            try {
              const res = await fetch('/api/atproto/provision', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'Failed to provision account');
              window.location.reload();
            } catch (ex) {
              err.textContent = ex.message;
              btn.disabled = false;
            }
          });
        </script>`
	}
  </div>
</body>
</html>`);
	}),
);
