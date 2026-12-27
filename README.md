# 🏛️ PinoySeoul Infrastructure Catalogue

Welcome to the central container library for **PinoySeoul**. This repository acts as the public anchor for our curated container collection.

## 🚀 Infrastructure Dashboard
Our entire tech stack is managed by an **Automated Mirror Engine** that ensures our containers are always up-to-date and transparently monitored.

| Resource | Status |
| :--- | :--- |
| **Mirror Engine** | [![Mirror Sync](https://github.com/pinoyseoul/infrastructure/actions/workflows/mirror.yml/badge.svg)](https://github.com/pinoyseoul/infrastructure/actions/workflows/mirror.yml) |
| **Live Catalogue** | [📊 View Public Project Board](https://github.com/orgs/pinoyseoul/projects/3) |
| **Public Registry** | [📦 Browse GHCR Packages](https://github.com/orgs/pinoyseoul/packages) |
| **Archival DOI** | [![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.23279127.svg)](https://doi.org/10.5281/zenodo.23279127) |
| **License** | [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT) |

---

## 🌐 Server Environments

Operations run across three coordinated server environments connected through an encrypted Zero Trust network mesh:

```mermaid
flowchart TD
    CF(["Cloudflare Zero Trust"])

    K["<b>Korea Server"]
    U["<b>America Server"]
    P["<b>Philippines Server"]

    CF -->|Secure Ingress| K
    CF -->|Secure Ingress| U
    CF -->|Secure Ingress| P

    K <-->|Backup Sync| P
    U <-->|Automated Transfer| P
```

### 1. Korea Server
* Central services, live digital broadcasting, task management, and operational record keeping.

### 2. America Server
* Media delivery, content indexing, and digital streaming automation.

### 3. Philippines Server
* On-premise studio infrastructure, master archival storage, and local media services.

---

## 🛡️ Network Security

* **Zero Trust Ingress:** Remote communication across servers is handled through Cloudflare Zero Trust tunnels.
* **Service Orchestration:** Stacks are declared through Docker Compose and coordinated via Portainer Server and Portainer Edge Agents.
* **Backup Strategy:** Cloud nodes run automated daily offsite snapshots. The studio storage node runs weekly incremental backups alongside offline cold-storage archives.

---

## 📦 Container Catalogue
The following applications are auto-discovered, mirrored, and tracked in this library.

*   **azuracast**: The heartbeat of our radio operations. A complete web radio management suite.
*   **jellyfin**: Our primary media streaming server for movies, shows, and live TV.
*   **jellyseerr**: A request management and discovery tool for our media ecosystem.
*   **navidrome**: High-performance music streaming server for our audio library.
*   **audiobookshelf**: Specialized server for managing and streaming audiobooks and podcasts.
*   **photoview**: High-performance photo gallery designed for privacy and large backups.
*   **kavita**: Advanced manga, comic, and ebook management systems.
*   **postgres**: Advanced relational database powering our core system services.
*   **mariadb**: Robust SQL database used for high-availability applications.
*   **redis**: High-speed in-memory data store for caching and real-time queues.
*   **elasticsearch**: Distributed search and analytics engine for deep data discovery.
*   **temporalio**: Modern workflow orchestration for reliable task execution.
*   **dbgate**: Cross-platform database manager for SQL and NoSQL clusters.
*   **cloudflared**: Secure Zero Trust tunnels for private access without open ports.
*   **watchtower**: Automated container update manager.
*   **glances**: Real-time system monitoring and hardware metrics dashboard.
*   **rclone**: For cloud storage backups and synchronization.
*   **syncthing**: Continuous file synchronization between our production and studio nodes.
*   **home-assistant**: Centralized automation platform for homelab management.
*   **kimai2**: Our core time tracking and professional attendance platform.
*   **planka**: Visual project management and workload tracking board.
*   **postiz-app**: All-in-one social media scheduling and outreach platform.
*   **docuseal**: Secure digital document signing and management.
*   **invoiceshelf**: Self-hosted business invoicing and financial tracking.
*   **vaultwarden**: Secure, lightweight password and secret management (Bitwarden-compatible).
*   **radarr**: Automated movie collection manager and downloader.
*   **sonarr**: Automated TV series collection manager and downloader.
*   **lidarr**: Automated music collection manager and downloader.
*   **bazarr**: Automated subtitle management and synchronization.
*   **readarr**: Automated book management and downloader.
*   **prowlarr**: Centralized indexer manager for all automation services.
*   **qbittorrent**, **ytdl-sub**, **gluetun**, **casaos**, **tachidesk**, **byparr**, **ytdlp2strm**, **portainer-ee**, **agent**, **edge-agent**

## 📚 OpenScience.ph Platforms
*   **pubpub** MIT PubPub built with OBRAA.
*   **dataverse**: Harvard Dataverse built with OBRAA.
*   **seaweedfs**, **rabbitmq**, **solr**, **postgres**, **python**, **alpine**

---

## 📄 License

Maintained by **PinoySeoul**.  
Released under the [MIT License](LICENSE).
