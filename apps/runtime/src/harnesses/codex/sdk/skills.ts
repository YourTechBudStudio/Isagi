/**
 * Listing a Codex worker's skills through a short-lived app-server, with the transport as a
 * parameter so it can be driven by synthetic replies. It starts no turn.
 */
import type { Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Effect, Schema } from 'effect';

import { boundedListing, normalizeSkills } from '../../drivers/sdk/index.js';
import type { OpenTransport } from './process.js';
import { SkillsListResponse } from './protocol.js';
import { failureAnnotations, shortLived } from './rpc.js';

/** The enabled skills of a worker in `cwd`, from `skills/list` in a fresh app-server. */
export const listSkillsWith =
  (open: OpenTransport) =>
  (cwd: string): Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable> =>
    boundedListing(
      shortLived(open, (rpc) =>
        rpc
          .request('skills/list', { cwds: [cwd] })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(SkillsListResponse))),
      ).pipe(
        Effect.map(({ data }) =>
          normalizeSkills(
            data.flatMap((entry) =>
              entry.skills.flatMap((skill) =>
                skill.enabled ? [{ name: skill.name, description: skill.description }] : [],
              ),
            ),
          ),
        ),
      ),
      (error) =>
        Effect.logWarning('Codex SDK worker skills unavailable').pipe(
          Effect.annotateLogs(failureAnnotations(error)),
        ),
    );
