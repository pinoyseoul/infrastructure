import React from 'react';

import { Classes } from '@blueprintjs/core';

import { GridWrapper } from 'components';

import './pricing.scss';

const Pricing = () => {
	return (
		<div id="pricing-container">
			<GridWrapper>
				<h1>Diamond Open Access: Free for Readers and Authors.</h1>
				<p className="description top">
					OpenScience.ph operates under the Diamond Open Access model. Readers enjoy full-text
					access with zero subscriptions or paywalls. Authors, faculty, and student researchers
					never pay Article Processing Charges (APCs) to submit or publish their scholarship.
					Infrastructure is sustained collectively through institutional partnerships with OBRA Incorporated.
				</p>
				<div className="pricing-tiers">
					<div className={`option ${Classes.CARD} ${Classes.ELEVATION_1}`}>
						<h2>Institutional Partnership</h2>
						<p>
							OpenScience.ph is maintained by OBRA Incorporated, an academic non-profit
							organization registered in the Philippines. We partner directly with Philippine
							State Universities and Colleges, Local Universities and Colleges, and private HEIs
							under Republic Act No. 12009 via Small Value Procurement.
						</p>
						<p>
							Partnership includes dedicated institutional subdomains, permanent digital preservation,
							OAI-PMH indexing feeds for global citation indexes, and turnkey accreditation compliance
							for CHED and AACCUP reviews.
						</p>
						<a
							href="/orgs/pricing"
							className={`${Classes.BUTTON} ${Classes.LARGE} ${Classes.INTENT_PRIMARY}`}
						>
							View Membership Tiers
						</a>
					</div>
					<div className={`option ${Classes.CARD} ${Classes.ELEVATION_1}`}>
						<h2>Editorial Services</h2>
						<p>
							OBRA Incorporated supports university presses, research offices, and scholarly
							societies with journal setup, back-file migration from OJS and PDF archives,
							starter templates, persistent ARK setup, and training for librarians and
							editorial boards.
						</p>
						<a
							href="https://openscience.ph/contact.xhtml"
							target="_blank"
							rel="noopener noreferrer"
							className={`${Classes.BUTTON} ${Classes.LARGE} ${Classes.INTENT_PRIMARY}`}
						>
							Contact OBRA
						</a>
					</div>
				</div>
				<p className="fine-print">
					Persistent identifiers are assigned to ensure permanent digital preservation and global discoverability across citation networks.
				</p>
			</GridWrapper>
		</div>
	);
};

export default Pricing;
