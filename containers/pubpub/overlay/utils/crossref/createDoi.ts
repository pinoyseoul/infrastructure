import type { Collection, Community, DepositTarget, Pub } from 'types';

const getFirstUuidComponent = (id: string) => id.split('-')[0];

const isPubTarget = (target: Pub | Collection): target is Pub => 'viewHash' in target || !('kind' in target);

export const createComponentDoi = (parentPub: Pub, childPub: Pub) => {
	if (parentPub.doi?.startsWith('ark:')) {
		return `ark:14373/j1${childPub.slug}`;
	}
	return `${parentPub.doi}/${getFirstUuidComponent(childPub.id)}`;
};

export default (community: Community, target?: Pub | Collection, _depositTarget?: DepositTarget) => {
	const imprint = community?.subdomain || 'journal';
	if (target) {
		if (isPubTarget(target)) {
			return `ark:14373/j1${target.slug}`;
		}
		return `ark:14373/c1.${imprint}.${target.slug}`;
	}
	return `ark:14373/c1.${imprint}`;
};
