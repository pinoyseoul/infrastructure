import type { Collection, Community, DepositTarget, Pub } from 'types';

import { PUBPUB_DOI_PREFIX } from './communities';

const getFirstUuidComponent = (id: string) => id.split('-')[0];

const isPubTarget = (target: Pub | Collection): target is Pub =>
	'viewHash' in target || !('kind' in target);

/**
 * Normalize an ARK prefix (e.g. "14373", "ark:/14373", "ark:14373", "ark:14373/j1")
 * while leaving external DOI prefixes (e.g. "10.12345") untouched.
 */
export const normalizePidPrefix = (rawPrefix?: string | null, service?: string | null): string => {
	const raw = (rawPrefix || PUBPUB_DOI_PREFIX || 'ark:14373').trim().replace(/\/+$/, '');
	if (/^ark:\//i.test(raw)) {
		return `ark:${raw.slice(5)}`.toLowerCase();
	}
	if (/^ark:/i.test(raw)) {
		return raw.toLowerCase();
	}
	if (service === 'ark' || /^\d+(\/[a-z0-9._-]+)?$/i.test(raw)) {
		return `ark:${raw}`.toLowerCase();
	}
	return raw;
};

export const createComponentDoi = (parentPub: Pub, childPub: Pub) => {
	if (parentPub.doi?.toLowerCase().startsWith('ark:')) {
		return `${parentPub.doi.replace(/\/+$/, '')}/${getFirstUuidComponent(childPub.id)}`;
	}
	return `${parentPub.doi}/${getFirstUuidComponent(childPub.id)}`;
};

export default (community: Community, target?: Pub | Collection, depositTarget?: DepositTarget) => {
	const prefix = normalizePidPrefix(depositTarget?.doiPrefix, depositTarget?.service);
	const imprint = community?.subdomain || getFirstUuidComponent(community.id);

	if (prefix.startsWith('ark:')) {
		// If the journal's DepositTarget already includes a shoulder (e.g. "ark:14373/j1"),
		// append the target slug directly; otherwise apply standard j1 (article) / c1 (issue) shoulders.
		const hasShoulder = /^ark:\d+\/.+/i.test(prefix);
		if (target) {
			if (isPubTarget(target)) {
				return hasShoulder ? `${prefix}${target.slug}` : `${prefix}/j1${target.slug}`;
			}
			return hasShoulder
				? `${prefix}.${imprint}.${target.slug}`
				: `${prefix}/c1.${imprint}.${target.slug}`;
		}
		return hasShoulder ? `${prefix}.${imprint}` : `${prefix}/c1.${imprint}`;
	}

	// External DOI prefix (e.g. 10.xxxx)
	const communityDoiPart = getFirstUuidComponent(community.id);
	const targetDoiPart = target ? `.${getFirstUuidComponent(target.id)}` : '';
	return `${prefix}/${communityDoiPart}${targetDoiPart}`;
};
