# ==============================================================================
# OpenScience.ph Sovereign Dataverse Unified Container
# Target: ghcr.io/pinoyseoul/dataverse:latest
# Base: gdcc/dataverse:latest
# ==============================================================================
FROM gdcc/dataverse:6.13.1-noble AS dvbase

# Compile PID-agnostic OBRAA Archiver plugin directly against dvbase classes (JDK 21 matching gdcc/dataverse:latest)
FROM eclipse-temurin:21-jdk AS obraa-builder
WORKDIR /build
COPY --from=dvbase /opt/payara/deployments/dataverse/WEB-INF/classes /dv-classes
COPY --from=dvbase /opt/payara/deployments/dataverse/WEB-INF/lib /dv-lib
COPY --from=dvbase /opt/payara/appserver/glassfish/modules /payara-modules
COPY obraa-archiver/src/main/java /build/src
RUN mkdir -p /build/classes && \
    find /build/src -name "*.java" > /build/sources.txt && \
    javac \
      -cp "/dv-classes:/dv-lib/*:/payara-modules/*" \
      -d /build/classes @/build/sources.txt && \
    jar cfe /build/dataverse-obraa-1.0.0.jar \
      org.obraa.dataverse.archiver.ObraaReconcileCli \
      -C /build/classes .

FROM dvbase

USER root

# Bake in compiled OBRAA Archiver plugin on dataverse.war WEB-INF/lib classpath
COPY --from=obraa-builder /build/dataverse-obraa-1.0.0.jar /opt/payara/deployments/dataverse/WEB-INF/lib/dataverse-obraa-1.0.0.jar

# Bake in verified OpenScience Facelets templates, header, and robots.txt
COPY docroot/contact.xhtml /opt/payara/deployments/dataverse/contact.xhtml
COPY docroot/dataset.xhtml /opt/payara/deployments/dataverse/dataset.xhtml
COPY docroot/loginpage.xhtml /opt/payara/deployments/dataverse/loginpage.xhtml
COPY docroot/search-include-fragment.xhtml /opt/payara/deployments/dataverse/search-include-fragment.xhtml
COPY docroot/dataverse_header.xhtml /opt/payara/deployments/dataverse/dataverse_header.xhtml
COPY docroot/404static.xhtml /opt/payara/deployments/dataverse/404static.xhtml
COPY docroot/citation-guide.xhtml /opt/payara/deployments/dataverse/citation-guide.xhtml
COPY docroot/guide.xhtml /opt/payara/deployments/dataverse/guide.xhtml
COPY docroot/dataverse.xhtml /opt/payara/deployments/dataverse/dataverse.xhtml
COPY docroot/datasetFieldForEditFragment.xhtml /opt/payara/deployments/dataverse/datasetFieldForEditFragment.xhtml
COPY docroot/robots.txt /opt/payara/deployments/dataverse/robots.txt

# Bake in authentic OpenScience.ph favicons and PWA manifest
COPY resources/images/fav/* /opt/payara/deployments/dataverse/resources/images/fav/
COPY resources/images/fav/favicon.ico /opt/payara/deployments/dataverse/favicon.ico

# Bake in standardized Solr search facets
COPY langBundles/staticSearchFields.properties /opt/payara/deployments/dataverse/WEB-INF/classes/propertyFiles/staticSearchFields.properties

# Create permanent docroot symlinks for logos, root favicon.ico, and academic sitemap
RUN ln -sf /dv/docroot/logos /opt/payara/appserver/glassfish/domains/domain1/docroot/logos && \
    ln -sf /dv/docroot/logos/favicon.ico /opt/payara/appserver/glassfish/domains/domain1/docroot/favicon.ico && \
    ln -sf /dv/docroot/sitemap /opt/payara/appserver/glassfish/domains/domain1/docroot/sitemap

# Stage GitOps-managed customization files and ARK SPI provider for boot-time sync into /dv bind mounts
COPY docroot/custom-stylesheet.css /opt/payara/openscience/custom-stylesheet.css
COPY docroot/custom-footer.html /opt/payara/openscience/custom-footer.html
COPY docroot/custom-homepage.html /opt/payara/openscience/custom-homepage.html
COPY spi-providers/ark-pidprovider-1.0.jar /opt/payara/openscience/ark-pidprovider-1.0.jar
RUN mkdir -p /opt/payara/scripts/init.d
COPY scripts/sync-openscience.sh /opt/payara/scripts/init.d/sync-openscience.sh
RUN sed -i 's/\r$//' /opt/payara/scripts/init.d/sync-openscience.sh && \
    chmod +x /opt/payara/scripts/init.d/sync-openscience.sh && \
    chown -R payara:payara /opt/payara/openscience/ /opt/payara/scripts/init.d/

# Ensure proper Payara ownership across webapp deployment
RUN chown -R payara:payara /opt/payara/deployments/dataverse/

USER payara
