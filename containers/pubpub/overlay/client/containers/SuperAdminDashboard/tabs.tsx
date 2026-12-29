import type { SuperAdminTabKind } from 'utils/superAdmin';

import React from 'react';

import CommunitySpam from './CommunitySpam';
import CommunityTemplates from './CommunityTemplates';
import CustomDomains from './CustomDomains';
import DepositTargets from './DepositTargets';
import DoiRedeposit from './DoiRedeposit';
import ExploreCommunities from './ExploreCommunities';
import FtpTargets from './FtpTargets';
import LandingPageFeatures from './LandingPageFeatures';
import Orgs from './Orgs';
import PlatformAnalytics from './PlatformAnalytics';
import ScamFiles from './ScamFiles';
import SuggestedOrgs from './SuggestedOrgs';
import UserSpam from './UserSpam';

type SuperAdminTab = {
	title: string;
	component: React.FC<any>;
};

export const superAdminTabs: Record<SuperAdminTabKind, SuperAdminTab> = {
	spam: {
		title: 'Journal Approvals',
		component: CommunitySpam,
	},
	exploreCommunities: {
		title: 'Journal Directory',
		component: ExploreCommunities,
	},
	landingPageFeatures: {
		title: 'Pinned Highlights',
		component: LandingPageFeatures,
	},
	orgs: {
		title: 'Institutions',
		component: Orgs,
	},
	suggestedOrgs: {
		title: 'Suggested Institutions',
		component: SuggestedOrgs,
	},
	templates: {
		title: 'Templates',
		component: CommunityTemplates,
	},
	customDomains: {
		title: 'Custom Domains',
		component: CustomDomains,
	},
	doiRedeposit: {
		title: 'ARK Redeposit',
		component: DoiRedeposit,
	},
	depositTargets: {
		title: 'Identifier Targets',
		component: DepositTargets,
	},
	ftpTargets: {
		title: 'Archive Delivery',
		component: FtpTargets,
	},
	analytics: {
		title: 'Analytics',
		component: PlatformAnalytics,
	},
	spamUsers: {
		title: 'User Moderation',
		component: UserSpam,
	},
	scamFiles: {
		title: 'File Takedown',
		component: ScamFiles,
	},
};
