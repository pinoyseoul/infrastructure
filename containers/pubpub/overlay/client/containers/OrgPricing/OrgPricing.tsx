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
		<a href="https://openscience.ph/contact.xhtml" className="hp-cta-button">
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
						OpenScience.ph is free for readers and authors. Universities, colleges,
						academic societies, and research institutes can host a branded research
						repository on openscience.ph alongside their peer-reviewed journals,
						conference proceedings, and monographs on journals.openscience.ph.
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
								<h3>Institutional Repository and Portal</h3>
								<p>
									A branded thesis and data repository on openscience.ph paired
									with a public institutional portal listing your journals,
									monographs, and featured articles.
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

					{/* Annual Sustaining Membership */}
					<section className="hp-section">
						<h2 className="hp-section-title">Annual Sustaining Membership</h2>
						<p>
							Membership fees sustain hosting, archival preservation, and editorial
							onboarding under OBRA Incorporated, a Philippine non-stock non-profit
							corporation. Public universities and colleges may enroll through
							Republic Act No. 12009 Small Value Procurement or an institutional
							Memorandum of Agreement.
						</p>
						<div className="hp-table-wrapper">
							<table className="hp-pricing-table">
								<thead>
									<tr>
										<th>Membership Tier</th>
										<th>Institutional Profile and Included Scope</th>
										<th className="hp-col-price">Annual Contribution</th>
									</tr>
								</thead>
								<tbody>
									<tr>
										<td className="hp-sector-cell">Founding Partner Grant</td>
										<td>
											Selected universities or societies under the ₱500,000
											National Open Science Consortium Fund
											<span className="hp-tier-note">
												Full 1-year in-kind infrastructure grant under a
												formal Academic Cooperation MOA, covering an
												institutional research repository on openscience.ph,
												journal onboarding, and permanent ARK identifiers.
											</span>
										</td>
										<td className="hp-col-price">₱0 (1-Year Grant)</td>
									</tr>
									<tr>
										<td className="hp-sector-cell">Community Member</td>
										<td>
											Provincial SUCs and single-campus colleges
											<span className="hp-tier-note">
												Branded institutional research repository on
												openscience.ph, 1 hosted journal on
												journals.openscience.ph, unlimited dataset
												archiving, and Google Scholar indexing.
											</span>
										</td>
										<td className="hp-col-price">₱72,000 / year</td>
									</tr>
									<tr>
										<td className="hp-sector-cell">Regular University</td>
										<td>
											Multi-campus SUCs and regional private universities
											<span className="hp-tier-note">
												All Community features, a custom university domain
												such as journals.univ.edu.ph, up to 3 hosted
												journals, and quarterly accreditation reports.
											</span>
										</td>
										<td className="hp-col-price">₱120,000 / year</td>
									</tr>
									<tr>
										<td className="hp-sector-cell">Research Flagship</td>
										<td>
											Flagship state universities and major research centers
											<span className="hp-tier-note">
												All Regular features, unlimited hosted journals and
												conference proceedings, priority engineering
												support, and institutional portal analytics.
											</span>
										</td>
										<td className="hp-col-price">₱180,000 / year</td>
									</tr>
								</tbody>
							</table>
						</div>
						<p style={{ marginTop: 16 }}>
							<strong>Permanent Open-Access Guarantee:</strong> All published
							articles, datasets, permanent ARK identifiers, and Internet Archive
							snapshots remain openly accessible forever. If an institution cannot
							renew its sustaining membership after a grant or membership term, its
							published scholarship is never paywalled or deleted.
						</p>
					</section>

					<OrgCta />
				</div>
			</GridWrapper>
		</div>
	);
};

export default OrgPricing;
