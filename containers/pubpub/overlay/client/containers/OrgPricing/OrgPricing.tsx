import React from 'react';

import { GridWrapper } from 'components';

import './orgPricing.scss';

const OrgCta = () => (
	<section className="hp-section hp-cta-section">
		<h2 className="hp-cta-title">Partner with OpenScience.ph</h2>
		<p className="hp-cta-description">
			Tell us about your institution and the journals you want to bring together. Our team
			will help you set up your institutional portal and onboard your editors.
		</p>
		<a href="mailto:support@openscience.ph" className="hp-cta-button">
			Contact OBRA Incorporated
		</a>
	</section>
);

const OrgPricing = () => {
	return (
		<div className="org-pricing-component">
			{/* Hero */}
			<div className="hp-hero">
				<div className="hp-hero-inner">
					<p className="hp-hero-eyebrow">Institutional Portals</p>
					<h1 className="hp-hero-title">Institutional Partnerships</h1>
					<p className="hp-hero-subtitle">
						Publishing on OpenScience.ph is free for readers and authors. Universities,
						colleges, academic societies, and research institutes can bring their
						journals, conference proceedings, and monographs together under one
						institutional portal.
					</p>
				</div>
			</div>

			<GridWrapper>
				<div className="hp-body">
					{/* What is an Institutional Portal */}
					<section className="hp-section">
						<p className="hp-lede">
							An Institutional Portal gives a university library, press, or research
							office a single place to coordinate and showcase its publications.
							Editors keep full control over their own journals, while institutional
							administrators gain a shared public portal, reusable journal templates,
							and aggregated readership reports.
						</p>
						<p className="hp-lede">
							OpenScience.ph is stewarded by OBRA Incorporated as a non-profit open
							scholarship commons for the Philippines. Institutional partnerships help
							sustain long-term server operations, permanent archival identifiers, and
							technical support without charging reading fees or publication fees.
						</p>
					</section>

					{/* Capabilities */}
					<section className="hp-section">
						<h2 className="hp-section-title">Included Capabilities</h2>
						<p>Every Institutional Portal includes:</p>
						<div className="hp-features-grid">
							<div className="hp-feature-card">
								<h3>Institutional Portal Page</h3>
								<p>
									A public home listing your university journals, monographs, and
									featured articles.
								</p>
							</div>
							<div className="hp-feature-card">
								<h3>Journal Curation</h3>
								<p>
									Organize departmental journals, conference proceedings, and
									working paper series under one roof.
								</p>
							</div>
							<div className="hp-feature-card">
								<h3>Readership Analytics</h3>
								<p>
									Combined traffic and publication reporting across all journals
									in your institution.
								</p>
							</div>
							<div className="hp-feature-card">
								<h3>Institutional Branding</h3>
								<p>
									Custom portal branding, institutional logo, and dedicated
									journal subdomains or custom domains.
								</p>
							</div>
							<div className="hp-feature-card">
								<h3>Reusable Templates</h3>
								<p>
									Standardize journal layouts, peer-review pages, licensing, and
									citation styles for new campus publications.
								</p>
							</div>
							<div className="hp-feature-card">
								<h3>Campus Discovery</h3>
								<p>
									Identify journals and articles from your faculty and invite them
									into your institutional portal.
								</p>
							</div>
						</div>
					</section>

					<OrgCta />

					{/* Partner Sectors */}
					<section className="hp-section">
						<h2 className="hp-section-title">Partner Sectors</h2>
						<p>
							OpenScience.ph works with academic and research institutions across the
							Philippines under transparent, non-profit partnership arrangements.
						</p>
						<div className="hp-table-wrapper">
							<table className="hp-pricing-table">
								<thead>
									<tr>
										<th>Sector</th>
										<th>Scope of Institutional Support</th>
									</tr>
								</thead>
								<tbody>
									<tr>
										<td className="hp-sector-cell">
											Public Universities and Colleges
										</td>
										<td>
											Institutional portals for state and local universities
											and colleges, including university presses, college
											journals, and student research publications under
											domestic academic partnership frameworks.
										</td>
									</tr>
									<tr>
										<td className="hp-sector-cell">
											Private Higher Education Institutions
										</td>
										<td>
											Multi-journal hosting, editorial onboarding, and
											long-term archival stewardship for university research
											offices and libraries.
										</td>
									</tr>
									<tr>
										<td className="hp-sector-cell">
											Academic Societies and Research Institutes
										</td>
										<td>
											Open-access journal, monograph, and conference
											proceedings hosting with permanent ARK identifiers and
											open harvesting.
										</td>
									</tr>
								</tbody>
							</table>
						</div>
					</section>

					<OrgCta />
				</div>
			</GridWrapper>
		</div>
	);
};

export default OrgPricing;
