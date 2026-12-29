import React from 'react';

import { AnchorButton } from '@blueprintjs/core';

import { communityUrl } from 'utils/canonicalUrls';

type Props = {
	subdomain: string;
};

const StaffVisitButton = (props: Props) => {
	const { subdomain } = props;
	const href = communityUrl({ subdomain });

	return (
		<AnchorButton
			minimal
			icon="share"
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			title="Open this journal directly with your SuperAdmin session"
		>
			Open journal
		</AnchorButton>
	);
};

export default StaffVisitButton;
