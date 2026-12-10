---
paths:
  - "src/**/*.ts"
  - "test/**/*.ts"
---

# Reading Genome Nexus responses

- **Record the edge cases before you map a field.** Before code reads a new upstream field, record as fixtures, on both builds, the responses that change its shape: no record, a block that is present but empty or null, an intergenic variant, an intronic or splice variant, and a GRCh38 variant whose numbering differs (BRAF). Write the mapping from those, not from one good response. A missing block is "unavailable", not "none found", unless a recording shows upstream leaves it out in that same case (e.g. no transcript, no protein position) when it has no record. (Repeated: placeholder `hgvspShort` on intronic variants, #31 Lessons; a guessed no-record shape, #43 Lessons and round 1; a missing `ptms` block read as none found, #44 round 2; retro #45.)
- **Data keyed to a transcript or a protein position can use another numbering.** Hotspots, PTMs and Mutation Assessor are keyed to a transcript, a transcript version or UniProt positions that may not be the selected transcript's (see the hotspot pitfall in `AGENTS.md`). Compare the key's transcript and version, or for UniProt-keyed data its protein change, with the selected transcript's; when no record comes back, use A8's isoform comparison. Never report "none found" when the key may use another numbering: report unavailable, with a warning that names both. Hotspots follow A5 and A18 instead. (Recurring review finding: #43 round 1, #44 rounds 1, 2 and 3; retro #45.)
