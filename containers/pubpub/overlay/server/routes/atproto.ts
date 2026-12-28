import { Router } from 'express';

import {
	getAtprotoAccountForUser,
	getCocoonConfig,
	provisionCocoonForUser,
	resolveAvailableHandle,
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
		const account = await getAtprotoAccountForUser(user.id, user.orcid);
		const suggestedHandle = account
			? account.handle
			: await resolveAvailableHandle(user.firstName || 'researcher');

		return res.status(200).json({
			configured,
			pdsUrl: `https://bluesky.${baseDomain}`,
			account,
			suggestedHandle,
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

router.get(
	'/atproto/claim',
	wrap(async (req, res) => {
		if (!req.user) {
			return res.redirect('/auth/orcid?returnTo=/atproto/claim');
		}
		const user = req.user as any;
		const account = await getAtprotoAccountForUser(user.id, user.orcid);
		const suggestedHandle = account
			? account.handle
			: await resolveAvailableHandle(user.firstName || 'researcher');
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
    body { font-family: system-ui, -apple-system, sans-serif; background: #0a192f; color: #f8fafc; margin: 0; padding: 40px 16px; }
    .card { max-width: 520px; margin: 0 auto; background: #112240; border: 1px solid #233554; border-radius: 12px; padding: 28px; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { color: #cbd5e1; line-height: 1.5; font-size: 14px; }
    label { display: block; margin-top: 16px; font-size: 13px; color: #94a3b8; }
    input { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0a192f; color: #f8fafc; font-size: 14px; }
    button { margin-top: 20px; width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #0284c7; color: #fff; font-weight: 600; font-size: 15px; cursor: pointer; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .box { margin-top: 16px; padding: 14px; border-radius: 8px; background: #0a192f; border: 1px solid #1e293b; font-size: 13px; }
    .err { color: #fca5a5; margin-top: 12px; font-size: 13px; }
    code { color: #38bdf8; }
  </style>
</head>
<body>
  <div class="card">
    <h1>OpenScience.ph Bluesky Identity</h1>
    <p>Signed in as <strong>${String(user.fullName || user.email).replace(/</g, '&lt;')}</strong>${user.orcid ? ` (ORCID: <code>${user.orcid}</code>)` : ''}.</p>
    ${
		account
			? `<div class="box">
          <strong>Your Bluesky account is active:</strong><br/><br/>
          Handle: <code>@${account.handle}</code><br/>
          DID: <code>${account.did}</code><br/>
          Hosting Provider (Custom PDS): <code>https://bluesky.openscience.ph</code><br/><br/>
          Sign in at <a href="https://bsky.app" style="color:#38bdf8">bsky.app</a> or the Bluesky mobile app by selecting <strong>Custom</strong> hosting provider.
        </div>`
			: `<form id="claimForm">
          <label>Handle (<code>@name.openscience.ph</code>)
            <input name="handle" value="${suggestedLabel}" required minlength="3" maxlength="20" pattern="[a-z0-9-]+" />
          </label>
          ${
				needsEmail
					? `<label>Email Address (for Bluesky password resets)
              <input name="email" type="email" required placeholder="you@university.edu" />
            </label>`
					: ''
			}
          <label>Set Bluesky Password (min 8 chars)
            <input name="password" type="password" required minlength="8" />
          </label>
          <button type="submit">Create My @openscience.ph Bluesky Account</button>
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
            try {
              const res = await fetch('/api/atproto/provision', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(Object.fromEntries(fd.entries())),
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
