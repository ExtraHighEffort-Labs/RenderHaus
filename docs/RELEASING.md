# Checking a release

The public branch is `prod`. Tags use a version and release letter, such as `v1.2.0a`. A GitHub prerelease marks a public beta.

Use a clean Git checkout and the dependencies in the [README](../README.md). Run `npm ci`, then `npm run release-check`. The gate checks the version, changelog, lockfile, build, types, tests and migration rehearsal. Deployment simulations run on Linux. Verify the pass record with `node scripts/release-record.mjs`.

The release ZIP contains the self-hosted source and lockfile. Check the ZIP against `SHA256SUMS.txt` before installing. Deployment to a hosted instance is separate from publishing a source release.
