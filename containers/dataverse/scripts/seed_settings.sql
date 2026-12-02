-- ==============================================================================
-- OpenScience.ph Sovereign Dataverse Native Settings Seed
-- Target: PostgreSQL dataverse database
-- ==============================================================================

INSERT INTO setting (name, lang, content) VALUES
(':GuidesBaseUrl', '', 'https://guides.dataverse.org/en'),
(':NavbarAboutUrl', '', 'https://obra.openscience.ph'),
(':NavbarGuidesUrl', '', '/guide.xhtml'),
(':NavbarSupportUrl', '', '/contact.xhtml'),
(':InheritParentTheme', '', 'true'),
(':SearchHighlighting', '', 'true'),
(':FileFixityChecksumAlgorithm', '', 'SHA-512'),
(':AllowCors', '', 'true')
ON CONFLICT (name, lang) DO UPDATE SET content = EXCLUDED.content;
