# ADR 0007 — Machine identity: a permanent id per installation

Status: accepted, implemented · 2026-12-26 · Refines D4 and D5. The slug stays the name; it is no longer the identity.

The phone told machines apart by slug alone, and the slug defaults to the hostname. Two PCs with one name were therefore one machine to the phone: adding the second silently replaced the first one's address and mixed both histories. Renaming a machine did the opposite and cut it off from its own history.

## Decision

- **Each installation has a permanent random id.** The reporter creates it on first use in `install-id`, beside `config.json`, and sends it as `installId` in `/ping` and in `/live/peers`. It has its own file so that `init` and older reporters, which rewrite `config.json`, cannot drop it. It is created whole and never replaced, so a daemon and a command started together agree. If it can be neither read nor saved the reporter sends none, rather than a new one at every start.
- **The id decides when both sides have one; otherwise the slug does, as before** (`sameInstallation` in `packages/sync-api`). A machine registered before ids existed takes the first id its address reports. Old reporters and old phones keep working with new ones.
- **A name clash is a question, never a merge.** Adding a machine whose name a known one already has, without an id proving they are the same, asks "Same machine" or "Different machine". "Same" continues that history: a reinstalled machine, or one at a new address before its id is known. "Different" adds it separately, and needs an id from the new machine.
- **The phone numbers namesakes itself.** The second "Nerve" is shown as "Nerve (2)" and stored under the slug `nerve-2`. The stored slug never changes once a machine is added, because event ids are derived from it. The slug the reporter sends now is kept beside it, so a renamed machine keeps its history.
- **An address that answers as another installation is not pulled.** The card says so. After a reinstall, adding the machine again and answering "Same machine" continues, with one full reconciliation.
- **One installation is never pulled into two machines.** If two old registrations turn out to be one installation, the second stops with a message to remove one of them.

## Consequences

- WSL distros and both sides of a dual-boot PC are separate installations, as they already were by slug.
- Copying burn's config folder to another PC copies its identity. Delete `install-id` on the copy.
- The id is random, says nothing about the machine, and goes only to devices on the tailnet (D12).
