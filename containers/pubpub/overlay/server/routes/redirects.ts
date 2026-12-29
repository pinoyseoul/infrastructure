import { Router } from 'express';

export const router = Router();

const portalDomain = process.env.BASE_PORTAL_DOMAIN || 'journals.openscience.ph';

const redirectHosts: Record<string, Record<string, string>> = {
	[portalDomain]: {
		'/help': 'https://openscience.ph/guide.xhtml',
	},
};

router.use((req, res, next) => {
	const hostValues = redirectHosts[req.hostname];
	if (hostValues) {
		const pathValue = hostValues[req.path];
		if (pathValue) {
			return res.redirect(pathValue);
		}
		const matchedPatternKey = Object.keys(hostValues).find((key) => {
			const reducedKey = key.replace('*', '');
			return key.indexOf('*') > -1 && req.path.indexOf(reducedKey) === 0;
		});
		if (matchedPatternKey) {
			const patternValue = hostValues[matchedPatternKey];
			const reducedKey = matchedPatternKey.replace('*', '');
			return res.redirect(patternValue.replace('$1', req.path.replace(reducedKey, '')));
		}
	}
	return next();
});
