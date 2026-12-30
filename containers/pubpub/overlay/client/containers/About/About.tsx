import React from 'react';

import { GridWrapper } from 'components';

import './about.scss';

const About = function () {
	return (
		<div id="about-container">
			<GridWrapper containerClassName="narrow">
				<h1>About OpenScience.ph</h1>
				<h2>
					An open research repository and scholarly publishing commons stewarded by OBRA
					Incorporated in partnership with Philippine higher education institutions.
				</h2>

				<h3>Research Repository</h3>
				<p>
					The OpenScience.ph Repository at{' '}
					<a href="https://openscience.ph">openscience.ph</a> (powered by Harvard
					Dataverse) provides institutional collections for undergraduate capstones,
					master&#39;s theses, doctoral dissertations, working papers, and research
					datasets, with support for open licensing and timed patent embargoes.
				</p>

				<h3>Scholarly Publishing</h3>
				<p>
					OpenScience.ph Journals at{' '}
					<a href="https://journals.openscience.ph">journals.openscience.ph</a> (powered
					by MIT PubPub) hosts peer-reviewed journals, conference proceedings, open
					monographs, and working paper series for university presses, academic
					departments, research societies, and scholar-led publications without paywalls
					or author fees.
				</p>

				<h3>Open Scholarship Standards</h3>
				<p>
					Published records receive permanent ARK identifiers so citations remain stable
					over time. Releases provide downloadable PDF, Word, EPUB, HTML, and JATS XML
					files alongside open OAI-PMH harvesting for Google Scholar and global library
					indexes. Authors and editors sign in with ORCID, and published works are
					preserved through OBRAA and the Internet Archive.
				</p>

				<h3>Stewardship</h3>
				<p>
					OpenScience.ph is maintained by OBRA Incorporated, an independent Philippine
					non-profit organization dedicated to public knowledge and digital preservation.
					Both the repository and journal platform operate under a diamond open-access
					model with no subscription walls for readers and no article processing charges
					for authors.
				</p>

				<h3>Contact</h3>
				<p>
					For institutional onboarding, <a href="/orgs/pricing">partnerships</a>, or
					technical assistance, write to{' '}
					<a href="mailto:support@openscience.ph">support@openscience.ph</a>.
				</p>
			</GridWrapper>
		</div>
	);
};

export default About;
