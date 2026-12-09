/**
 * _31_policy_approval.spec.ts
 *
 * The approval round trip, end to end and for real: a fake OpenAI-compatible
 * server asks for a tool call, the renderer goes through `ai.send-with-tools`,
 * the policy answers `ask`, the banner appears, and then Approve must actually
 * run the command (audit line written) while Reject must not. A command that no
 * rule covers runs straight through with no banner at all.
 *
 * Everything here is the real chain — the only fake is the model itself. Policy
 * decisions come from a seeded `policy.json`. `rm -rf` would NOT work as an
 * approval trigger: it is a builtin `deny`, and user rules are appended after
 * the builtin table, so the builtin matches first and nothing is ever asked.
 * `whoami` is covered by no builtin rule, so a user rule can mark it `ask`.
 */

import {test, expect} from './fixtures';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const POLICY = {
  version: 1,
  rules: [
    {
      id: 'e2e-ask-whoami',
      source: 'user',
      since: 1,
      // `equals`, NOT `basename`: normalizePolicy() folds every rule's
      // `when.command.basename` into the shared dangerous-command list, so a
      // basename rule for `whoami` makes `whoami` "dangerous" and the builtin
      // deny-exec-dangerous-command (which sorts first) wins — the rule can
      // then never produce an `ask`.
      when: {verb: 'exec', command: {equals: 'whoami'}},
      decision: 'ask',
    },
  ],
};

function settingsFor(apiUrl: string) {
  return {
    revision: Date.now(),
    general: {autoUpdate: false, proxyId: '', language: 'en'},
    ui: {
      profileLabelLength: 10,
      profileSideNavType: 'flat',
      secretLabelLength: 10,
      secretLabelLengthInDropDown: 8,
      theme: 'pink-bluegrey',
    },
    groups: [],
    tags: [],
    terminal: {
      localTerminal: {
        type: process.platform === 'win32' ? 'cmd' : 'bash',
        execPath: '',
        defaultOpen: false,
      },
    },
    fileExplorer: {},
    remoteDesktop: {
      vncClipboardCompatibleMode: false,
      vncCompressionLevel: 6,
      vncQuality: 7,
    },
    ai: {
      mode: 'web',
      apiUrl,
      token: 'sk-test-e2e',
      model: 'gpt-4o',
      acpCommand: '',
      acpArgs: '',
      acpModel: '',
      useContext: true,
      // isAgent = agentMode && mode === 'web'. Without it the renderer takes the
      // plain `ai.send-chat` path and never attempts a tool call.
      agentMode: true,
    },
    isNew: false,
    version: '4.0.2',
    compatibleVersion: '1.0.0',
  };
}

type FakeModel = {port: number; requests: () => number; close: () => Promise<void>};

/**
 * The first request is answered with the requested tool call; every request
 * after that with a plain assistant message, so the tool loop terminates.
 */
async function startFakeModel(toolName: string, args: object): Promise<FakeModel> {
  let seen = 0;
  const first = {
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: {name: toolName, arguments: JSON.stringify(args)},
        }],
      },
    }],
  };
  const rest = {choices: [{message: {role: 'assistant', content: 'done'}}]};

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8');
      if (!req.url || !req.url.includes('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      // The agent path is non-streaming; refusing `stream:true` keeps the client
      // on the JSON path instead of hanging on an SSE body it never receives.
      if (body.includes('"stream":true')) {
        res.writeHead(400).end('streaming not supported by the fake');
        return;
      }
      seen += 1;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(seen === 1 ? first : rest));
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as {port: number}).port);
    });
  });

  return {
    port,
    requests: () => seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Every `audit-*.log` line under the per-test YAET_HOME, parsed. */
function auditLines(root: string): any[] {
  const out: any[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.startsWith('audit-') && entry.name.endsWith('.log')) {
        for (const line of fs.readFileSync(full, 'utf-8').split('\n')) {
          if (!line.trim()) continue;
          try {
            out.push(JSON.parse(line));
          } catch {
            out.push({_raw: line});
          }
        }
      }
    }
  };
  walk(root);
  return out;
}

/** The audit `ingress` entry for one tool call — not the outer IPC request. */
function toolIngress(lines: any[], command: string) {
  return lines.find(
    (l) => l.phase === 'ingress' && l.tool === 'local_execute' && l.args?.command === command,
  );
}

/** True when that request completed successfully. */
function succeeded(lines: any[], requestId: string) {
  return lines.some((l) => l.phase === 'result' && l.requestId === requestId && l.ok === true);
}

async function sendMessage(mainWindow: any, text: string) {
  await mainWindow.locator('button[aria-label="Toggle AI Assistant"]').click();
  await mainWindow.waitForTimeout(500);
  // Electron's userData (which holds the chat history) is shared between
  // launches, so start from a clean chat or the request carries every previous
  // test's messages.
  const header = mainWindow.locator('.chat-container .header-left');
  if (await header.count()) {
    await header.click();
    await mainWindow.waitForTimeout(300);
    const newChat = mainWindow.locator('.chat-container .history-dropdown .new-chat-item');
    if (await newChat.count()) {
      await newChat.click();
      await mainWindow.waitForTimeout(400);
    }
  }
  const textarea = mainWindow.locator('.chat-container textarea[placeholder*="Ask AI"]');
  await expect(textarea).toBeVisible({timeout: 10000});
  await textarea.fill(text);
  await mainWindow.locator('.chat-container .chat-input-area .send-btn').click();
}

test.describe('31. Policy approval flow', () => {
  let model: FakeModel;

  test.beforeEach(async ({tempUserData}, testInfo) => {
    // A benign command must not match the `whoami` rule, so the tool call is
    // chosen from the test name rather than hardcoded.
    const args = testInfo.title.includes('benign')
      ? {command: 'echo yaet-e2e-ok'}
      : {command: 'whoami'};
    model = await startFakeModel('local_execute', args);

    const yaetDir = path.join(tempUserData, '.yaet');
    fs.mkdirSync(yaetDir, {recursive: true});
    fs.writeFileSync(
      path.join(yaetDir, 'settings.json'),
      JSON.stringify(settingsFor(`http://127.0.0.1:${model.port}/v1`)),
      'utf-8',
    );
    fs.writeFileSync(path.join(yaetDir, 'policy.json'), JSON.stringify(POLICY), 'utf-8');
  });

  test.afterEach(async () => {
    await model?.close();
  });

  test('approve runs the command and records the audit line', async ({mainWindow, tempUserData}) => {
    await sendMessage(mainWindow, 'please run whoami');

    const banner = mainWindow.locator('.chat-container .approval-banner');
    await expect(banner).toBeVisible({timeout: 30000});
    await expect(banner).toContainText('local_execute');
    await expect(banner).toContainText('whoami');

    await banner.locator('button:has-text("Approve")').click();
    await expect(banner).toBeHidden({timeout: 15000});

    // The command really ran: the ingress entry is correlated by requestId with
    // a `result` entry that reports ok. Ingress alone proves nothing — it is
    // written before the approval decision, so it exists even for a rejection.
    await expect
      .poll(
        () => {
          const lines = auditLines(tempUserData);
          const ingress = toolIngress(lines, 'whoami');
          return !!ingress && succeeded(lines, ingress.requestId);
        },
        {timeout: 20000, intervals: [500, 1000, 2000]},
      )
      .toBe(true);
  });

  test('reject leaves the command unexecuted', async ({mainWindow, tempUserData}) => {
    await sendMessage(mainWindow, 'please run whoami');

    const banner = mainWindow.locator('.chat-container .approval-banner');
    await expect(banner).toBeVisible({timeout: 30000});

    await banner.locator('button:has-text("Reject")').click();
    await expect(banner).toBeHidden({timeout: 15000});

    // Give the loop time to (not) run anything, then assert nothing did.
    await mainWindow.waitForTimeout(3000);

    const lines = auditLines(tempUserData);
    const ingress = toolIngress(lines, 'whoami');
    expect(ingress, 'the attempt itself is audited').toBeTruthy();
    expect(
      succeeded(lines, ingress.requestId),
      'a rejected command must not produce a successful result',
    ).toBe(false);
    const approval = lines.find((l) => l.phase === 'approval' && l.requestId === ingress.requestId);
    expect(approval?.decision).toBe('denied');
  });

  test('a benign command runs without a banner', async ({mainWindow, tempUserData}) => {
    await sendMessage(mainWindow, 'please echo something');

    // No rule covers `echo`, so the default decision applies → no approval.
    const banner = mainWindow.locator('.chat-container .approval-banner');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      expect(await banner.count()).toBe(0);
      await mainWindow.waitForTimeout(250);
    }

    // The tool result is not rendered as chat text (the run ends with the
    // model's own reply), so execution is proven by the audit trail.
    await expect
      .poll(() => auditLines(tempUserData).length, {timeout: 20000, intervals: [500, 1000, 2000]})
      .toBeGreaterThan(0);
    const lines = auditLines(tempUserData);
    const ingress = toolIngress(lines, 'echo yaet-e2e-ok');
    expect(ingress, 'the benign command is audited too').toBeTruthy();
    expect(succeeded(lines, ingress.requestId), 'and it completed').toBe(true);
  });
});
