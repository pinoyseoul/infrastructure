import React from 'react';

import { GridWrapper } from 'components';

import './about.scss';

const About = function () {
	return (
		<div id="about-container">
			<GridWrapper containerClassName="narrow">
				<h1>About OpenScience.ph Journals</h1>
				<h2>
					Open-access scholarly publishing stewarded by OBRA Incorporated in partnership
					with Philippine higher education institutions.
				</h2>

				<h3>What We Publish</h3>
				<p>
					OpenScience.ph Journals hosts peer-reviewed journals, conference proceedings,
					open monographs, and working paper series. It is built for university presses,
					academic departments, research societies, and independent scholar-led
					publications that want reliable web-native publishing without paywalls or author
					fees.
				</p>

				<h3>Built for Open Scholarship</h3>
				<p>
					Every published work can receive a permanent ARK identifier under our
					institutional authority (<code>ark:14373</code>) so citations remain stable over
					time. Published releases support downloadable PDF, Word, EPUB, HTML, and JATS
					XML formats, open OAI-PMH harvesting for library indexes, ORCID sign-in for
					authors and editors, and archival preservation through OBRAA and the Internet
					Archive. Research datasets can be archived alongside articles in our companion
					data repository at{' '}
					<a href="https://openscience.ph">openscience.ph</a>.
				</p>

				<h3>Stewardship and Sustainability</h3>
				<p>
					OpenScience.ph is maintained by OBRA Incorporated, an independent Philippine
					non-profit organization dedicated to public knowledge and digital preservation.
					Journals on the platform follow a diamond open-access model with no subscription
					walls for readers and no article processing charges for authors.
				</p>

				<h3>Support and Contact</h3>
				<p>
					For journal onboarding, institutional partnerships, or technical assistance,
					write to{' '}
					<a href="mailto:support@openscience.ph">support@openscience.ph</a>.
				</p>
			</GridWrapper>
		</div>
	);
};

export default About;
