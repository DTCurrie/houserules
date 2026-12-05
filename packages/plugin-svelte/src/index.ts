import { definePlugin, scriptPermission } from '@houserules/api';
import type { Action, ModuleDef, PluginApi } from '@houserules/api';

export default definePlugin((api: PluginApi): ModuleDef[] => [
  svelteModule(api),
  svelteMcpModule(api),
]);

/**
 * Ships the path-scoped Svelte 5 rule, plus an opt-in SvelteKit guide.
 *
 * The guide is an option value of this module rather than a module of its own, because it is
 * a dangling pointer without the base rule installed alongside it: it opens by assuming
 * `svelte.md`.
 *
 * `defaults: []`: SvelteKit is not true of every Svelte repo (a component library is Svelte
 * with no router at all), so it is an explicit choice, made once the caller knows this repo
 * actually uses SvelteKit.
 */
function svelteModule(api: PluginApi): ModuleDef {
  const id = 'svelte';
  return {
    id,
    title: 'Svelte 5 rule (.claude/rules/svelte.md)',
    group: 'optional',
    uses: [
      { id: 'typescript', package: '@houserules/plugin-typescript' },
      { id: 'code-comments', package: '@houserules/plugin-prose' },
      { id: 'code-cleanliness' },
      { id: 'prose-voice', package: '@houserules/plugin-prose' },
      { id: 'accessibility', package: '@houserules/plugin-accessibility' },
      { id: 'orchestrate' },
      { id: 'three', package: '@houserules/plugin-three' },
    ],
    options: {
      prompt: 'Install the SvelteKit guide alongside the base rule?',
      choices: [{ value: 'sveltekit', label: 'SvelteKit' }],
      defaults: [],
    },
    hint: (): string => {
      return 'path-scoped rule for Svelte 5 runes and component conventions, with an opt-in SvelteKit guide';
    },
    defaultEnabled: (): boolean => {
      return false;
    },
    plan: (_ctx, answers): Action[] => {
      const chosen = answers.moduleOptions[`${api.alias}/${id}`] ?? [];
      const guideActions: Action[] = chosen.includes('sveltekit')
        ? [
            api.payload.rule(
              id,
              'sveltekit',
              'SvelteKit routing, load functions, and form actions, opt-in via svelte options',
            ),
          ]
        : [];
      return [
        ...guideActions,
        api.payload.rule(
          id,
          'svelte',
          'path-scoped Svelte 5 rune and component-authoring rule, loaded only when a Svelte file is in the working set',
        ),
        api.payload.script(
          id,
          'svelte-lint.mjs',
          "checks mechanical and hybrid clauses of svelte.md and sveltekit.md: no <slot>, no onDestroy in .svelte components, +server.ts export names, hooks.*.ts handleError presence, and the repo's own ESLint config wiring for eslint-plugin-svelte",
        ),
        api.payload.agent(
          id,
          'svelte-reviewer',
          'read-only reviewer for one Svelte file, the autofixer plus a read against the Svelte rules',
        ),
        {
          kind: 'merge-settings',
          module: id,
          fragment: {
            permissions: { allow: [scriptPermission('svelte-lint.mjs')] },
          },
        },
        {
          kind: 'advise',
          text: "Svelte rule installed at .claude/rules/svelte.md, path-scoped via its `paths:` frontmatter (**/*.svelte, **/*.svelte.ts, **/*.svelte.js) so Claude Code loads it only when Svelte code is in the working set. Trim or widen `paths:` to where this repo's Svelte code actually lives. Keep the frontmatter — a rule file WITHOUT `paths:` is loaded on every turn. Install the `svelte-mcp` module separately for the Svelte MCP server (svelte-autofixer and live docs), since that config does not defer to this rule. .claude/scripts/svelte-lint.mjs checks five mechanical and hybrid clauses: no <slot>, no onDestroy in .svelte components (svelte/no-on-destroy-in-component), +server.ts export names, hooks.*.ts handleError presence, and the repo's own ESLint config wiring for eslint-plugin-svelte. Run it with `node .claude/scripts/svelte-lint.mjs <files>`. UNMEASURED: this checker has never run against a real corpus of .svelte, +server.ts, or hooks.*.ts files, only against paired fire-or-stay-silent fixtures. Treat its findings as a starting point, and report a false positive rather than working around it. The svelte-reviewer agent reviews one Svelte file per run: brief it with the file's absolute path, the repo root, and the Svelte version. It calls the Svelte autofixer when the Svelte MCP server is wired and reads without it otherwise.",
          module: id,
        },
      ];
    },
  };
}

/**
 * Ships the three Svelte MCP server configs (HTTP, stdio, VS Code) as kit-owned files under
 * `.claude/mcp/`, namespaced by server name via `api.payload.mcp`. The names were once
 * `mcp.http.json` and friends, which would have collided with any second plugin shipping an MCP
 * config, since `plan.ts` treats two sources at one dest as a bug rather than deduping it.
 *
 * A module of its own, not an option value of `svelteModule`, because the dependency runs
 * the other way: an MCP config does not defer to the base rule the way the SvelteKit guide
 * does. `svelte.md` mentions the server when this module is installed, but installing this
 * module requires nothing from `svelte.md` in return.
 *
 * `defaultEnabled(): false`, since installing three files still leaves the server
 * unconfigured until wired into `.mcp.json` or an editor's own MCP config, and houserules never
 * writes `.mcp.json` for the user.
 */
function svelteMcpModule(api: PluginApi): ModuleDef {
  const id = 'svelte-mcp';
  return {
    id,
    title: 'Svelte MCP server config (.claude/mcp/)',
    group: 'optional',
    hint: (): string => {
      return 'HTTP, stdio, and VS Code configs for the Svelte MCP server (svelte-autofixer, live docs)';
    },
    defaultEnabled: (): boolean => {
      return false;
    },
    plan: (): Action[] => {
      return [
        api.payload.mcp(
          id,
          'svelte',
          'http',
          'Svelte MCP server config, HTTP transport',
        ),
        api.payload.mcp(
          id,
          'svelte',
          'stdio',
          'Svelte MCP server config, stdio transport',
        ),
        api.payload.mcp(
          id,
          'svelte',
          'vscode',
          'Svelte MCP server config for VS Code',
        ),
        {
          kind: 'advise',
          text: "Svelte MCP configs installed under .claude/mcp/: svelte.http.json, svelte.stdio.json, and svelte.vscode.json. None of these are wired in yet, since houserules never writes .mcp.json. Copy the `mcpServers` block from either svelte.http.json or svelte.stdio.json into this repo's own .mcp.json (http and stdio are alternatives, use one, not both), or for VS Code copy svelte.vscode.json into its own MCP config. An unused MCP server costs context on every turn, so remove it once you stop using it. If you installed an earlier version of this module, the old .claude/mcp/mcp.http.json, mcp.stdio.json, and vscode.mcp.json are removed on update, and anything you already copied into .mcp.json is untouched. The server's tools are mcp__svelte__svelte-autofixer, mcp__svelte__list-sections, and mcp__svelte__get-documentation by full callable name. A subagent with an explicit tools list, such as an /orchestrate task-worker, gets them only when orchestrate.workerTools in .claude/houserules.config.json lists them, followed by npx houserules update.",
          module: id,
        },
      ];
    },
  };
}
