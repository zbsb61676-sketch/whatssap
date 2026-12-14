# WhatsApp AI Studio — Encrypted Desktop Edition

Device-side Electron desktop edition of WhatsApp AI Studio. All WhatsApp sessions, AI rules, and credentials stay encrypted on the user's own device (using their own residential IP) instead of a shared cloud server.

## Security Architecture

- **Hardware-Bound AES-256-GCM Vault (`security/deviceVault.js`)**: Encrypts local license and session secrets using an `scryptSync` key derived from the device's hardware Machine ID (Windows `MachineGuid` + CPU + MAC). Moving the data directory to another machine fails authentication.
- **Ed25519 Hardware-Locked Licensing (`security/licenseGuard.js`)**: Licenses are signed offline with your private Ed25519 key (`.keys/private.pem`) and verified against the embedded public key and the user's Machine ID.
- **V8 Bytecode Compilation (`scripts/build-protected.mjs`)**: Bundles the backend with `esbuild` and compiles it to V8 `.jsc` bytecode via `bytenode` (removing `.cjs` source).

## Setup & Build (Windows)

1. Install desktop dependencies:
   ```powershell
   cd desktop-edition
   npm.cmd install
   ```

2. Build the protected Windows installer (`.exe`):
   ```powershell
   npm.cmd run pack:win
   ```
   This builds `frontend/dist`, generates an Ed25519 keypair in `desktop-edition/.keys/private.pem` (if not present), compiles `dist-protected/backend.jsc`, and packages the installer under `desktop-edition/dist/`.

3. Issue a hardware-locked license key for a user's Machine ID:
   ```powershell
   npm.cmd run issue-license -- --machine <MACHINE_ID> --name "Customer Name" --plan pro --days 365
   ```
