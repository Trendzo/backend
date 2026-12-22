import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import prettier from 'eslint-config-prettier';

export default [
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        project: './tsconfig.json',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      // Strict typing — match user's "no slack" stance
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'warn',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      // An explicit `default` is handling, not an oversight.
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      'prefer-const': 'error',
      // `x == null` (null or undefined) is the one loose comparison with a precise meaning; everything else is strict.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // One upload service, enforced. Storage vendor SDKs may only be imported by the
      // drivers; everything else goes through `@/shared/storage/index.js`. Without this
      // the rule is a convention people drift from.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@aws-sdk/*', 'cloudinary'],
              message:
                'Import storage through @/shared/storage/index.js — vendor SDKs belong in src/shared/storage/drivers/ only.',
            },
          ],
        },
      ],
    },
  },
  {
    // MONEY PATHS: an error that is caught must be handled, not dropped. A swallowed failure here is a refund
    // that never went out, an invoice that was never issued, a ledger row that never landed - and nobody told.
    // Allowed: rethrow, return a value that records the failure (see shared/invariants/run.ts), or a best-effort
    // NOTIFICATION (a push that fails must not undo the money step it reports; the call is named notify*).
    // Everything else belongs in the outbox (shared/jobs) so it is retried and, if dead, alerted.
    // This bans the SILENT swallow. A per-item catch that logs and moves on to the next item of a sweep (retried
    // next tick, visible in the logs) is how the lifecycle sweeps isolate a poisoned order; that pattern is not covered.
    files: [
      'src/shared/{settlement,payments,refunds,invoicing,wallet,ledger,pos,orders,driver-cash,jobs,returns,held-items,loyalty,referrals,spin,invariants,approvals,discounts,promotions}/**/*.ts',
      'src/modules/admin/**/*.ts',
      'src/modules/*/{settlement,payments,wallet,pos,refunds,early-disbursement,orders,loyalty,drivers}/**/*.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CatchClause > BlockStatement[body.length=0]',
          message: 'An empty catch swallows a money-path error. Rethrow it, record it, or move the work to the outbox.',
        },
        {
          selector:
            "CallExpression[callee.property.name='catch']:not([callee.object.callee.name=/^notify/]) > ArrowFunctionExpression.arguments[body.type='Identifier'][body.name='undefined']",
          message: '.catch(() => undefined) swallows a money-path error. Handle it, or move the work to the outbox.',
        },
        {
          selector:
            "CallExpression[callee.property.name='catch']:not([callee.object.callee.name=/^notify/]) > ArrowFunctionExpression.arguments[body.type='BlockStatement'][body.body.length=0]",
          message: '.catch(() => {}) swallows a money-path error. Handle it, or move the work to the outbox.',
        },
      ],
    },
  },
  {
    // The drivers are the one place a vendor SDK is allowed.
    files: ['src/shared/storage/drivers/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    ignores: ['dist/**', 'node_modules/**', 'src/db/migrations/**'],
  },
  prettier,
];
