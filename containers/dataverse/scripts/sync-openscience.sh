#!/bin/bash
set -e
mkdir -p /dv/docroot /dv/spi-providers
for f in custom-stylesheet.css custom-footer.html custom-homepage.html; do
  rm -f "/dv/docroot/$f"
  cp "/opt/payara/openscience/$f" "/dv/docroot/$f"
done
rm -f /dv/spi-providers/ark-pidprovider-1.0.jar
cp /opt/payara/openscience/ark-pidprovider-1.0.jar /dv/spi-providers/ark-pidprovider-1.0.jar
