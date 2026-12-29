export const getCookieOptions = () => {
	const host = typeof window !== 'undefined' ? window.location.host : '';
	return {
		expires: 365 * 1000,
		...(host.includes('openscience.ph') && { domain: '.openscience.ph' }),
		...(host.includes('pubpub.org') && { domain: '.pubpub.org' }),
		...(host.includes('duqduq.org') && { domain: '.duqduq.org' }),
	};
};
