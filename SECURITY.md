# Safe setup and reporting

TreeMapper is a local tool for a trusted home network. The Node server listens on the network and has no user login. People who can reach it can operate the lights, change settings and access local scans. Keep the server and WLED off the public internet. Never forward their ports or run them on shared public Wi-Fi.

Use the address printed by your own computer. Check it before accepting a local certificate. The optional iPhone scanner accepts a self-signed certificate for the configured host. Use the public [Studio demo](https://jacobmgoodnight.github.io/treemapper-studio/) to try effects without starting a local server.

The server stores recordings, controller reports, backups and TLS keys in the local data directory. Keep that directory private. When reporting an issue, remove network addresses, controller names, personal photos, tokens and device identifiers. Never attach a full data folder, certificate key, controller configuration or unreviewed logs.

For security-sensitive reports, use GitHub's **Security → Report a vulnerability** option when available. Keep confidential details out of public issues.
