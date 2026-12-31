import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

interface MockEmitter<T> {
  event: (listener: (e: T) => void) => { dispose: () => void };
  fire: (data: T) => void;
}

function createMockVscode() {
  const executedCommands: Array<{ command: string; args: unknown[] }> = [];

  class EventEmitter<T> implements MockEmitter<T> {
    private listeners: Array<(e: T) => void> = [];
    readonly event = (listener: (e: T) => void) => {
      this.listeners.push(listener);
      return {
        dispose: () => {
          this.listeners = this.listeners.filter((l) => l !== listener);
        },
      };
    };
    fire(data: T): void {
      for (const listener of this.listeners) {
        listener(data);
      }
    }
  }

  return {
    executedCommands,
    vscodeMock: {
      EventEmitter,
      workspace: {
        getConfiguration: () => ({
          get: () => '',
        }),
      },
      commands: {
        executeCommand: (command: string, ...args: unknown[]) => {
          executedCommands.push({ command, args });
          return Promise.resolve();
        },
      },
      window: {
        showErrorMessage: () => Promise.resolve(undefined),
        showInformationMessage: () => Promise.resolve(undefined),
      },
    },
  };
}

function createMockContext(initialSecrets: Record<string, string>, initialState: Record<string, unknown>) {
  const secretsMap = new Map<string, string>(Object.entries(initialSecrets));
  const stateMap = new Map<string, unknown>(Object.entries(initialState));

  const context = {
    secrets: {
      get: async (key: string) => secretsMap.get(key),
      store: async (key: string, value: string) => {
        secretsMap.set(key, value);
      },
      delete: async (key: string) => {
        secretsMap.delete(key);
      },
    },
    globalState: {
      get: <T>(key: string) => stateMap.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {
        if (value === undefined) {
          stateMap.delete(key);
        } else {
          stateMap.set(key, value);
        }
      },
    },
  };

  return { context, secretsMap, stateMap };
}

describe('AuthProvider.authenticatedFetch', () => {
  const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
  const originalFetch = globalThis.fetch;
  let executedCommands: Array<{ command: string; args: unknown[] }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let AuthProviderClass: any;

  beforeEach(() => {
    const mock = createMockVscode();
    executedCommands = mock.executedCommands;

    (Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown })._load = function (
      request: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (request === 'vscode') {
        return mock.vscodeMock;
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    delete require.cache[require.resolve('./authProvider')];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    AuthProviderClass = require('./authProvider').AuthProvider;
  });

  afterEach(() => {
    (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = originalLoad;
    globalThis.fetch = originalFetch;
  });

  it('clears auth state when token is expired and refresh fails', async () => {
    const { context, secretsMap, stateMap } = createMockContext(
      {
        'insforge.authToken': 'expired-access-token',
        'insforge.refreshToken': 'invalid-refresh-token',
      },
      {
        'insforge.userData': { id: 'u1', email: 'user@example.com' },
        'insforge.tokenExpiry': Date.now() - 60_000,
      }
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const provider = new AuthProviderClass(context);
    provider.setCurrentOrg({ id: 'org-1', name: 'Org 1' });
    provider.setCurrentProject({ id: 'proj-1', name: 'Proj 1', region: 'us', appkey: 'key' });

    const authEvents: boolean[] = [];
    provider.onDidChangeAuth((loggedIn: boolean) => authEvents.push(loggedIn));

    const orgs = await provider.getOrganizations();

    assert.deepEqual(orgs, []);
    assert.equal(secretsMap.get('insforge.authToken'), undefined);
    assert.equal(secretsMap.get('insforge.refreshToken'), undefined);
    assert.equal(stateMap.get('insforge.userData'), undefined);
    assert.equal(stateMap.get('insforge.tokenExpiry'), undefined);
    assert.equal(provider.getCurrentOrg(), null);
    assert.equal(provider.getCurrentProject(), null);
    assert.deepEqual(authEvents, [false]);
    assert.ok(
      executedCommands.some(
        (c) => c.command === 'setContext' && c.args[0] === 'insforge.isLoggedIn' && c.args[1] === false
      )
    );
  });

  it('clears auth state on 401 response when refresh fails', async () => {
    const { context, secretsMap, stateMap } = createMockContext(
      {
        'insforge.authToken': 'revoked-access-token',
        'insforge.refreshToken': 'invalid-refresh-token',
      },
      {
        'insforge.userData': { id: 'u1', email: 'user@example.com' },
        'insforge.tokenExpiry': Date.now() + 300_000,
      }
    );

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/oauth/v1/token')) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          statusText: 'Bad Request',
        });
      }
      return new Response(null, { status: 401, statusText: 'Unauthorized' });
    }) as typeof fetch;

    const provider = new AuthProviderClass(context);
    const authEvents: boolean[] = [];
    provider.onDidChangeAuth((loggedIn: boolean) => authEvents.push(loggedIn));

    const orgs = await provider.getOrganizations();

    assert.deepEqual(orgs, []);
    assert.equal(secretsMap.get('insforge.authToken'), undefined);
    assert.equal(secretsMap.get('insforge.refreshToken'), undefined);
    assert.equal(stateMap.get('insforge.userData'), undefined);
    assert.equal(stateMap.get('insforge.tokenExpiry'), undefined);
    assert.deepEqual(authEvents, [false]);
  });

  it('refreshes expired token and returns data when refresh succeeds', async () => {
    const { context, secretsMap } = createMockContext(
      {
        'insforge.authToken': 'expired-access-token',
        'insforge.refreshToken': 'valid-refresh-token',
      },
      {
        'insforge.userData': { id: 'u1', email: 'user@example.com' },
        'insforge.tokenExpiry': Date.now() - 60_000,
      }
    );

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/oauth/v1/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'fresh-access-token',
            refresh_token: 'fresh-refresh-token',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ organizations: [{ id: 'org-1', name: 'Org 1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const provider = new AuthProviderClass(context);
    const authEvents: boolean[] = [];
    provider.onDidChangeAuth((loggedIn: boolean) => authEvents.push(loggedIn));

    const orgs = await provider.getOrganizations();

    assert.deepEqual(orgs, [{ id: 'org-1', name: 'Org 1' }]);
    assert.equal(secretsMap.get('insforge.authToken'), 'fresh-access-token');
    assert.deepEqual(authEvents, []);
  });
});
