# Focusboard Testing Strategy

## Overview

Focusboard uses **Vitest** as the test runner with **React Testing Library** for component testing. The test suite focuses on ensuring correctness of business logic, state management, and user interactions.

## Test Stack

| Tool | Purpose |
|------|---------|
| Vitest | Test runner and assertion library |
| React Testing Library | Component rendering and interaction |
| jsdom | Browser environment simulation |
| @testing-library/user-event | Realistic user interaction simulation |

## Running Tests

```bash
# Run all tests once
npm run test:run

# Run tests in watch mode
npm run test

# Run tests with coverage report
npm run test:coverage

# Run specific test file
npm run test:run -- src/app/state.test.ts
```

## Test Organization

```
src/
├── app/
│   ├── state.test.ts         # State reducer tests (53 tests)
│   ├── storage.test.ts       # Persistence and migration tests (13 tests)
│   ├── filters.test.ts       # Filtering logic tests (32 tests)
│   ├── metrics.test.ts       # Metrics calculation tests (18 tests)
│   ├── utils.test.ts         # Utility function tests (21 tests)
│   ├── exportImport.test.ts  # Export/import tests (21 tests)
│   └── useKeyboardNav.test.ts # Keyboard navigation tests (22 tests)
├── components/
│   ├── Board.test.tsx        # Board component tests (11 tests)
│   ├── CardModal.test.tsx    # Card editor tests (32 tests)
│   └── SettingsPanel.test.tsx # Settings tests (26 tests)
└── test/
    └── security.test.tsx     # XSS and security tests (33 tests)
```

**Total: 282 tests**

## Testing Patterns

### 1. State Reducer Tests

Test all reducer actions and state transitions:

```typescript
describe("ADD_CARD action", () => {
  it("creates card with correct defaults", () => {
    const { result } = renderHook(() => useAppState());

    act(() => {
      result.current.dispatch({
        type: "ADD_CARD",
        column: "todo",
        title: "New Task",
      });
    });

    expect(result.current.state.cards).toHaveLength(1);
    expect(result.current.state.cards[0].title).toBe("New Task");
  });
});
```

### 2. Component Tests

Test rendering and user interactions:

```typescript
describe("CardModal", () => {
  it("displays card data when open", () => {
    const card = createCard({ title: "Test Card" });
    render(<CardModal open={true} card={card} {...handlers} />);

    expect(screen.getByDisplayValue("Test Card")).toBeInTheDocument();
  });

  it("calls onSave with updated data", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();

    render(<CardModal {...defaultProps} onSave={onSave} />);

    await user.clear(screen.getByDisplayValue("Test Card"));
    await user.type(screen.getByRole("textbox", { name: /title/i }), "Updated");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Updated" })
    );
  });
});
```

### 3. Security Tests

Test XSS prevention and data integrity:

```typescript
describe("XSS Prevention", () => {
  it.each(xssPayloads)("safely renders malicious input: %s", (payload) => {
    const card = createCard({ title: payload });
    render(<Board cards={[card]} {...props} />);

    // Script tags should not execute
    expect(document.body.innerHTML).not.toContain("<script>");
  });
});
```

### 4. Storage Migration Tests

Test data migration between versions:

```typescript
describe("storage migration", () => {
  it("migrates v1 state to v3 format", () => {
    localStorage.setItem("focusboard:v1", JSON.stringify(v1State));

    const state = loadState();

    expect(state.columns).toBeDefined();
    expect(state.tagCategories).toBeDefined();
    expect(state.tags).toBeDefined();
  });
});
```

## Test Helpers

### Creating Test Data

```typescript
// Helper to create cards with defaults
const createCard = (overrides: Partial<Card> = {}): Card => ({
  id: "test-card-1",
  column: "todo",
  title: "Test Card",
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  tags: [],
  checklist: [],
  ...overrides,
});

// Helper to create full state
const makeState = (overrides: Partial<AppState> = {}): AppState => ({
  cards: [],
  columns: DEFAULT_COLUMNS,
  templates: [],
  settings: DEFAULT_SETTINGS,
  tagCategories: DEFAULT_TAG_CATEGORIES,
  tags: DEFAULT_TAGS,
  ...overrides,
});
```

### Mocking

```typescript
// Mock localStorage
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

// Mock timers for animations
vi.useFakeTimers();
act(() => {
  vi.advanceTimersByTime(1000);
});
```

## Coverage Goals

| Category | Target | Current |
|----------|--------|---------|
| Statements | 80% | ~85% |
| Branches | 75% | ~80% |
| Functions | 80% | ~85% |
| Lines | 80% | ~85% |

### Areas with High Coverage

- State reducer actions
- Filtering logic
- Storage persistence
- Export/import validation

### Areas with Lower Coverage

- Animation components (visual)
- Error boundaries
- Network error handling

## Writing New Tests

### Checklist for New Features

1. **Unit tests** for pure functions (utils, filters, metrics)
2. **Reducer tests** for new actions
3. **Component tests** for UI changes
4. **Integration tests** for feature workflows

### Test File Template

```typescript
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

describe("FeatureName", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("rendering", () => {
    it("renders correctly with default props", () => {
      // ...
    });
  });

  describe("interactions", () => {
    it("handles user action correctly", async () => {
      const user = userEvent.setup();
      // ...
    });
  });

  describe("edge cases", () => {
    it("handles empty data gracefully", () => {
      // ...
    });
  });
});
```

## Continuous Integration

Tests run automatically on:
- Every push to main
- Pull request creation
- Pull request updates

```yaml
# .github/workflows/ci.yml
- name: Run tests
  run: npm run test:run
```

### Model reviews on a pull request

Two checks send a pull request to an OpenAI model, because Claude wrote most of the code. `review` reads every change except docs and lockfiles, however small. `security-review` reads only security-sensitive files. Both are copies of the workflows in `shipit-factory`, where their tests are. They need the repo secret `OPENAI_API_KEY`, and each push is a paid run.

- **Something that should have been reviewed and was not is red.** The message says whether it looks like an outage and what to do. Nothing in a commit message skips either check.
- **A must-fix is red.** For `review` that depends on the repo variable `SHIPIT_REVIEW_STRICT` being `true`. Without it, the finding is posted and the check stays green.
- **Pictures and fonts (png, jpg, jpeg, gif, webp, ico, woff, woff2) and deleted binary files** are named in the comment and stay green. Any other binary file, such as a PDF, is red. A change of only docs and pictures is not sent to `review`.

| Repo variable | Should be | What it does |
|---|---|---|
| `SHIPIT_REVIEW_STRICT` | `true` | A must-fix fails `review`. |
| `SHIPIT_REVIEW_REQUIRED`, `SHIPIT_SECURITY_REQUIRED` | not set | Set to `false` in a long outage, so an unreviewed change is a warning. Remove it afterwards. |

## Debugging Tests

### Run Single Test

```bash
npm run test:run -- -t "test name pattern"
```

### Verbose Output

```bash
npm run test:run -- --reporter=verbose
```

### Debug in VS Code

Add to `.vscode/launch.json`:

```json
{
  "type": "node",
  "request": "launch",
  "name": "Debug Tests",
  "program": "${workspaceFolder}/node_modules/vitest/vitest.mjs",
  "args": ["run", "--no-coverage"],
  "console": "integratedTerminal"
}
```

## Common Issues

### Test Isolation

Each test should be independent. Always reset state:

```typescript
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});
```

### Async Operations

Use `waitFor` for async state updates:

```typescript
await waitFor(() => {
  expect(screen.getByText("Updated")).toBeInTheDocument();
});
```

### User Events

Prefer `userEvent` over `fireEvent` for realistic interactions:

```typescript
// Good
const user = userEvent.setup();
await user.click(button);

// Avoid
fireEvent.click(button);
```

## Smoke-test account (runtime verification without Claire)

Runtime verification (CLI mutation loops, two-tab realtime passes, CI smoke
round-trips) runs against a **dedicated smoke account**, never Claire's:

- `npm run smoke:setup` (→ `scripts/smoke-account.sh`) idempotently ensures the
  `focusboard-smoke@focusboard.invalid` auth user and mints it a fresh
  all-scopes API token (stored at `~/.config/focusboard/smoke-credentials.json`,
  0600; the plaintext is never printed). Re-run after any phase that adds
  scopes — it revokes prior smoke tokens and re-mints with the current full set.
- `npm run smoke:setup -- --gh-secret` additionally syncs the token, email and
  password to the `smoke-authed` GitHub **environment** as `SHIPIT_SMOKE_AUTH_TOKEN`,
  `FOCUSBOARD_SMOKE_EMAIL` and `FOCUSBOARD_SMOKE_PASSWORD`. See
  [CI smoke secrets](#ci-smoke-secrets-the-smoke-authed-environment) below.
- Use it locally via `FOCUSBOARD_TOKEN=$(jq -r .token ~/.config/focusboard/smoke-credentials.json) fb …`
  so Claire's own `fb auth` credentials are never displaced.
- The smoke user's board is created by the app's own new-user path on first
  sign-in — deliberately not seeded by the script, so fresh-user save/load gets
  exercised too.

## CI smoke secrets (the `smoke-authed` environment)

The post-deploy smoke gate is two workflows, split by whether they hold a credential:

| Workflow | Runs on | Secrets | Checks |
|---|---|---|---|
| `runtime-smoke.yml` | every deploy, previews included | none, ever | `SHIPIT_SMOKE_PATHS`, the UI selector |
| `runtime-smoke-authed.yml` | production deploys of commits on `main` | five, from the `smoke-authed` environment | `SHIPIT_SMOKE_AUTH_PATHS`, `scripts/smoke-authed.sh` (OAuth login + authed AI call) |

Why the split: `runtime-smoke.yml` fires on `deployment_status`, and for that event
GitHub runs the workflow file from the deployed commit. A pull request can therefore
rewrite that file, so any secret it names is readable by a pull request. The authed
workflow fires on `workflow_run`, which always uses the file on `main`, and its job is
bound to the GitHub Environment `smoke-authed`, which only accepts runs from `main`.
The token and the login are only sent to `SHIPIT_SMOKE_AUTH_ORIGIN` in
`.shipit-gates/smoke.conf`, never to a preview URL.

Rules:

- The five secrets (`SHIPIT_SMOKE_AUTH_TOKEN`, `FOCUSBOARD_SMOKE_EMAIL`,
  `FOCUSBOARD_SMOKE_PASSWORD`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`) live in the
  `smoke-authed` environment only. No repository-level copies.
- `smoke-authed` must restrict deployment branches to `main`. If it allows every
  branch the authed job fails with "UNSAFE SETUP".
- `runtime-smoke.yml` must never reference `secrets.*`.
  `api/_lib/smoke-workflow-secrets.test.ts` fails CI if it does, or if a secret is named
  outside the environment-bound job.
- Authed and login checks run against production only. A preview deploy gets the
  unauthenticated checks.
- CI reads `smoke.conf`, the gate scripts and `scripts/*-smoke.mjs` from `main`. A change
  to any of them takes effect after merge, not on its own pull request.

## Token scope refresh

Tokens are scope-frozen at mint, so every phase that adds scopes leaves
existing tokens unable to call the new endpoints. `npm run token:scopes --
--email <user-email>` (→ `scripts/token-scopes.sh`) bumps all of that user's
non-revoked tokens to the current full scope set via the service key — no
Settings-UI visit, nothing printed but token ids/names. Run it after any
phase that adds scopes (keep the script's scope list in sync with
`api/_lib/token.ts`).
