import { existsSync, readdirSync } from 'node:fs';

import type { Corpus } from './transcript-events.js';
import { isHeadlessSession, skillFires } from './transcript-events.js';
import { renderTable } from './render-table.js';

export interface SkillAdoptionReport {
  counts: SkillCount[];
  installed: string[];
  dead: string[];
  /**
   * Interactive sessions with any hook fire. In a document with no {@link headlessSessions},
   * this and {@link totalSessions} count headless runs too.
   */
  toolsetActiveSessions: number;
  /** Interactive sessions, the denominator for {@link toolsetActiveSessions}. */
  totalSessions: number;
  /** Headless runs left out of both counts. Absent in a document exported before they were told apart. */
  headlessSessions?: number;
}

interface SkillCount {
  skill: string;
  model: number;
  user: number;
}

export function computeSkillAdoption(
  corpus: Corpus,
  skillsDir: string,
): SkillAdoptionReport {
  const bySkill = new Map<string, { model: number; user: number }>();
  for (const fire of skillFires(corpus)) {
    const row = bySkill.get(fire.skill) ?? { model: 0, user: 0 };
    row[fire.source] += 1;
    bySkill.set(fire.skill, row);
  }
  const counts: SkillCount[] = [...bySkill.entries()]
    .map(([skill, row]) => ({ skill, model: row.model, user: row.user }))
    .sort((a, b) => b.model + b.user - (a.model + a.user));

  const installed = existsSync(skillsDir)
    ? readdirSync(skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  const dead = installed.filter((name) => !bySkill.has(name));

  let toolsetActiveSessions = 0;
  let headlessSessions = 0;
  for (const [sessionId, session] of corpus.sessions) {
    if (isHeadlessSession(corpus, sessionId)) headlessSessions += 1;
    else if (session.hookFires.length > 0) toolsetActiveSessions += 1;
  }

  return {
    counts,
    installed,
    dead,
    toolsetActiveSessions,
    totalSessions: corpus.sessions.size - headlessSessions,
    headlessSessions,
  };
}

export function renderSkillAdoption(report: SkillAdoptionReport): string[] {
  const lines = ['-- skills --', ''];
  if (report.counts.length) {
    lines.push(
      ...renderTable(
        ['skill', 'model', 'user', 'total'],
        report.counts.map((row) => [
          row.skill,
          row.model,
          row.user,
          row.model + row.user,
        ]),
      ),
      '',
      '  (model = Skill tool invocations; user = typed slash commands, built-ins included)',
    );
  } else {
    lines.push('  no skill fires in this corpus');
  }
  lines.push(
    `  toolset-active sessions: ${report.toolsetActiveSessions} of ${report.totalSessions} (any hook fire; adoption reads against these)`,
  );
  if (report.headlessSessions)
    lines.push(
      `  (${report.headlessSessions} headless run(s) left out of that count. The skill table still holds their fires.)`,
    );
  if (report.installed.length)
    lines.push(
      '',
      `  unused here (installed, zero fires): ${report.dead.join(', ') || 'none'}`,
      "  (zero fires in this repo's local transcripts. This machine only, so a skill run on another machine or repo still appears here. An unfired skill leaves no trace, so this cannot tell an unused skill from a newly installed one.)",
    );
  return lines;
}
