import React from 'react';

import { Router } from 'express';

import Html from 'server/Html';
import { getAllOrgsForDirectory } from 'server/org/queries';
import { ForbiddenError, handleErrors } from 'server/utils/errors';
import { getInitialData } from 'server/utils/initData';
import { hostIsValid } from 'server/utils/routes';
import { generateMetaComponents, renderToNodeStream } from 'server/utils/ssr';

export const router = Router();

router.get('/orgs', async (req, res, next) => {
	if (!hostIsValid(req, 'pubpub')) {
		return next();
	}

	try {
		const initialData = await getInitialData(req);

		const allOrgs = await getAllOrgsForDirectory();
		const orgs = initialData.loginData.isSuperAdmin
			? allOrgs
			: allOrgs.filter((org: any) => org.isActive && !org.isPrivate);

		return renderToNodeStream(
			res,
			<Html
				chunkName="OrgDirectory"
				initialData={initialData}
				viewData={{ orgs }}
				headerComponents={generateMetaComponents({
					initialData,
					title: 'Institutions · OpenScience.ph',
					description: 'Explore partner institutions publishing open scholarship on OpenScience.ph.',
				})}
			/>,
		);
	} catch (err) {
		return handleErrors(req, res, next)(err);
	}
});
