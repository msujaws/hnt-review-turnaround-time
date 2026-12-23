import { describe, expect, it, vi } from 'vitest';

import {
  createConduitClient,
  extractLandingFromTransactions,
  extractSamplesFromTransactions,
  fetchPhabSamples,
  type ConduitClient,
  type PhabRevision,
  type PhabTransaction,
} from './phabricator';

const revision = (): PhabRevision => ({
  id: 234_567,
  phid: 'PHID-DREV-abcdefghijklmnopqrst',
  authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
  dateModified: 1_761_000_000,
});

const mkTransaction = (partial: Partial<PhabTransaction>): PhabTransaction => ({
  id: 1,
  phid: 'PHID-XACT-DREV-aaaaaaaaaaaaaaaaaaaa',
  type: 'comment',
  authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
  dateCreated: 1_761_000_000,
  fields: {},
  ...partial,
});

const loginByPhid = new Map<string, string>([
  ['PHID-USER-authoraaaaaaaaaaaaaa', 'author-user'],
  ['PHID-USER-revieweraaaaaaaaaaaaa', 'alice'],
  ['PHID-USER-reviewerbbbbbbbbbbbbb', 'bob'],
  ['PHID-USER-outsidereviewerccccc', 'charlie'],
]);

// Shared fixture: reviewer 'alice' is requested and never acts. Under an open
// revision status we'd emit pending; under a terminal status we must not.
const requestedButNeverActed = (): PhabTransaction[] => [
  mkTransaction({
    id: 1,
    type: 'reviewers',
    authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
    dateCreated: 1_761_000_000,
    fields: {
      operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
    },
  }),
];

// Shared fixture: alice is added, acts once (`firstAction`), then the author
// updates the diff and Phab records a request-review. The completed sample
// stays as the first-response measurement; the new round only surfaces as
// pending.
const reRequested = (firstAction: string): PhabTransaction[] => [
  ...requestedButNeverActed(),
  mkTransaction({
    id: 2,
    type: firstAction,
    authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
    dateCreated: 1_761_003_600,
  }),
  mkTransaction({
    id: 3,
    type: 'request-review',
    authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
    dateCreated: 1_761_090_000,
  }),
];

describe('extractSamplesFromTransactions', () => {
  it('returns no samples when there are no transactions', () => {
    const result = extractSamplesFromTransactions(revision(), [], loginByPhid);
    expect(result.samples).toEqual([]);
    expect(result.pending).toEqual([]);
  });

  it('returns no sample but emits pending when a reviewer is added and never acts', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
    ];
    const { samples, pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples).toEqual([]);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      source: 'phab',
      id: 'PHID-DREV-abcdefghijklmnopqrst',
      revisionId: 234_567,
      author: 'author-user',
      reviewer: 'alice',
      requestedAt: new Date(1_761_000_000 * 1000).toISOString(),
    });
  });

  it('emits a sample when a reviewer is added and later comments', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'comment',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
    ];
    const { samples, pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      source: 'phab',
      id: 'PHID-DREV-abcdefghijklmnopqrst',
      revisionId: 234_567,
      author: 'author-user',
      reviewer: 'alice',
    });
    expect(pending).toEqual([]);
  });

  it('treats accept as a reviewer action', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_007_200,
      }),
    ];
    expect(extractSamplesFromTransactions(revision(), txs, loginByPhid).samples).toHaveLength(1);
  });

  it('ignores comments by the revision author', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'comment',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
    ];
    const { samples } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples).toEqual([]);
  });

  it('emits one sample per reviewer', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [
            { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
            { operation: 'add', phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
          ],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'comment',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
      mkTransaction({
        id: 3,
        type: 'accept',
        authorPhid: 'PHID-USER-reviewerbbbbbbbbbbbbb',
        dateCreated: 1_761_010_800,
      }),
    ];
    const { samples } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples.map((s) => s.reviewer).sort()).toEqual(['alice', 'bob']);
  });

  it('uses the earliest action after the request timestamp', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'comment',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_007_200,
      }),
      mkTransaction({
        id: 3,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_010_800,
      }),
    ];
    const { samples } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples[0]?.firstActionAt).toBe(new Date(1_761_007_200 * 1000).toISOString());
  });

  it('ignores actions that happened before the reviewer was added', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'comment',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
      }),
      mkTransaction({
        id: 2,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
    ];
    // The pre-request comment doesn't count; alice is now pending because the
    // post-request request never had a follow-up action.
    const { samples, pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples).toEqual([]);
    expect(pending.map((p) => p.reviewer)).toEqual(['alice']);
  });

  it('filters samples to the allowed reviewer phids when provided', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [
            { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
            { operation: 'add', phid: 'PHID-USER-outsidereviewerccccc' },
          ],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
      mkTransaction({
        id: 3,
        type: 'accept',
        authorPhid: 'PHID-USER-outsidereviewerccccc',
        dateCreated: 1_761_003_600,
      }),
    ];
    const { samples } = extractSamplesFromTransactions(revision(), txs, loginByPhid, {
      allowedReviewerPhids: new Set(['PHID-USER-revieweraaaaaaaaaaaaa']),
    });
    expect(samples.map((s) => s.reviewer)).toEqual(['alice']);
  });

  it('drops the revision entirely when the author is not in allowedAuthorPhids', () => {
    // Revision authored by a non-team member — even if a team reviewer acts,
    // nothing should be emitted (neither sample nor pending). The
    // author-on-team gate runs before any per-transaction work.
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
    ];
    const { samples, pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid, {
      allowedReviewerPhids: new Set(['PHID-USER-revieweraaaaaaaaaaaaa']),
      allowedAuthorPhids: new Set(['PHID-USER-someoneelseaaaaaaaaa']),
    });
    expect(samples).toEqual([]);
    expect(pending).toEqual([]);
  });

  it('keeps an off-team author revision when a team project was ever requested as reviewer', () => {
    // D330157: Herald added the rotation group, it was later removed, and a
    // team member stayed on as the requested reviewer.
    const projectPhid = 'PHID-PROJ-rotationaaaaaaaaaaa';
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [
            { operation: 'add', phid: projectPhid },
            { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
          ],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_100,
        fields: { operations: [{ operation: 'remove', phid: projectPhid }] },
      }),
    ];
    const { pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid, {
      allowedReviewerPhids: new Set(['PHID-USER-revieweraaaaaaaaaaaaa', projectPhid]),
      allowedAuthorPhids: new Set(['PHID-USER-someoneelseaaaaaaaaa']),
      projectMembers: new Map([[projectPhid, new Set(['PHID-USER-revieweraaaaaaaaaaaaa'])]]),
    });
    expect(pending.map((p) => p.reviewer)).toEqual(['alice']);
  });

  it('emits the sample when the author is in allowedAuthorPhids', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
    ];
    const { samples } = extractSamplesFromTransactions(revision(), txs, loginByPhid, {
      allowedReviewerPhids: new Set(['PHID-USER-revieweraaaaaaaaaaaaa']),
      allowedAuthorPhids: new Set([
        'PHID-USER-authoraaaaaaaaaaaaaa',
        'PHID-USER-revieweraaaaaaaaaaaaa',
      ]),
    });
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ reviewer: 'alice', author: 'author-user' });
  });

  it('uses the latest request after a remove/re-request cycle, not the first one', () => {
    // Reviewer added at T1, removed at T2, re-added at T3, acts at T4.
    // The sample's requestedAt should be T3 (latest active request), not T1.
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
        fields: {
          operations: [{ operation: 'remove', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 3,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_007_200,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 4,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_010_800,
      }),
    ];
    const { samples } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples).toHaveLength(1);
    expect(samples[0]?.requestedAt).toBe(new Date(1_761_007_200 * 1000).toISOString());
  });

  it('pairs the reviewer action with the request that immediately preceded it when there are multiple cycles', () => {
    // Request T1 → review T2 → remove T3 → re-request T4 → (no further action).
    // Only the first completed cycle should produce a sample (T1, T2). No pending
    // re-opens once the reviewer has already acted — they're not "still waiting."
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_000_000,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_761_003_600,
      }),
      mkTransaction({
        id: 3,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_007_200,
        fields: {
          operations: [{ operation: 'remove', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
      mkTransaction({
        id: 4,
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_761_010_800,
        fields: {
          operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
        },
      }),
    ];
    const { samples, pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
    expect(samples).toHaveLength(1);
    expect(samples[0]?.requestedAt).toBe(new Date(1_761_000_000 * 1000).toISOString());
    expect(samples[0]?.firstActionAt).toBe(new Date(1_761_003_600 * 1000).toISOString());
    expect(pending).toEqual([]);
  });

  describe('pending extraction', () => {
    it('does not emit pending when add is followed by remove', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
          },
        }),
        mkTransaction({
          id: 2,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_003_600,
          fields: {
            operations: [{ operation: 'remove', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
          },
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
      expect(samples).toEqual([]);
      expect(pending).toEqual([]);
    });

    it('skips pending for reviewers outside the allowed set', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [
              { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
              { operation: 'add', phid: 'PHID-USER-outsidereviewerccccc' },
            ],
          },
        }),
      ];
      const { pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid, {
        allowedReviewerPhids: new Set(['PHID-USER-revieweraaaaaaaaaaaaa']),
      });
      expect(pending.map((p) => p.reviewer)).toEqual(['alice']);
    });

    it('uses the latest active request timestamp for a pending reviewer after a remove/re-add cycle', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
          },
        }),
        mkTransaction({
          id: 2,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_003_600,
          fields: {
            operations: [{ operation: 'remove', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
          },
        }),
        mkTransaction({
          id: 3,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_007_200,
          fields: {
            operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
          },
        }),
      ];
      const { pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.requestedAt).toBe(new Date(1_761_007_200 * 1000).toISOString());
    });

    it('skips pending for the revision author (self-pending)', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [{ operation: 'add', phid: 'PHID-USER-authoraaaaaaaaaaaaaa' }],
          },
        }),
      ];
      const { pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
      expect(pending).toEqual([]);
    });

    it('drops pending for reviewers whose phid has no login mapping', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [{ operation: 'add', phid: 'PHID-USER-unknownxxxxxxxxxxxxx' }],
          },
        }),
      ];
      const { pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
      expect(pending).toEqual([]);
    });

    it('emits separate pending entries for multiple unacted-on reviewers', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [
              { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
              { operation: 'add', phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
            ],
          },
        }),
      ];
      const { pending } = extractSamplesFromTransactions(revision(), txs, loginByPhid);
      expect(pending.map((p) => p.reviewer).sort()).toEqual(['alice', 'bob']);
    });
  });

  describe('revision status gate on pending emission', () => {
    // Revision is either terminal (abandoned/published/draft/accepted) or the
    // ball is in the author's court (changes-planned = author acknowledged,
    // needs-revision = reviewer requested changes). In either case the
    // reviewer is not blocking, so pending would strand them in the overdue
    // list.
    for (const nonBlocking of [
      'abandoned',
      'published',
      'draft',
      'accepted',
      'changes-planned',
      'needs-revision',
    ] as const) {
      it(`emits no pending when revision.status is ${nonBlocking} because the reviewer is not blocking`, () => {
        const { samples, pending } = extractSamplesFromTransactions(
          { ...revision(), status: nonBlocking },
          requestedButNeverActed(),
          loginByPhid,
        );
        expect(samples).toEqual([]);
        expect(pending).toEqual([]);
      });
    }

    it('still emits pending when revision.status is needs-review', () => {
      const { pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        requestedButNeverActed(),
        loginByPhid,
      );
      expect(pending).toHaveLength(1);
      expect(pending[0]?.reviewer).toBe('alice');
    });

    it('treats undefined revision.status as open so legacy fixtures keep emitting pending', () => {
      // revision() does not set status; this is the back-compat path for every
      // pre-existing test in this file and for any caller that builds a
      // PhabRevision inline without going through fetchRevisions.
      const { pending } = extractSamplesFromTransactions(
        revision(),
        requestedButNeverActed(),
        loginByPhid,
      );
      expect(pending).toHaveLength(1);
    });

    it('still completes a sample when the reviewer acted and the revision is now needs-revision', () => {
      // Regression guard: narrowing the pending gate must not break completed
      // sample emission. Sample emission runs before the pending gate, so a
      // reviewer who commented on a revision now in needs-revision must still
      // produce a completed sample with firstActionAt set.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
          },
        }),
        mkTransaction({
          id: 2,
          type: 'comment',
          authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
          dateCreated: 1_761_003_600,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-revision' },
        txs,
        loginByPhid,
      );
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({
        source: 'phab',
        reviewer: 'alice',
        firstActionAt: new Date(1_761_003_600 * 1000).toISOString(),
      });
      expect(pending).toEqual([]);
    });
  });

  describe('author re-requests review after the reviewer responded', () => {
    it('emits pending from the re-request while keeping the first-response sample', () => {
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        reRequested('inline'),
        loginByPhid,
      );
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({
        reviewer: 'alice',
        requestedAt: new Date(1_761_000_000 * 1000).toISOString(),
        firstActionAt: new Date(1_761_003_600 * 1000).toISOString(),
      });
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        reviewer: 'alice',
        requestedAt: new Date(1_761_090_000 * 1000).toISOString(),
      });
    });

    it('drops the pending entry once the reviewer acts on the new round', () => {
      const txs = [
        ...reRequested('comment'),
        mkTransaction({
          id: 4,
          type: 'comment',
          authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
          dateCreated: 1_761_093_600,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        txs,
        loginByPhid,
      );
      expect(samples).toHaveLength(1);
      expect(pending).toEqual([]);
    });

    it('does not reopen a reviewer whose last action was accept', () => {
      // Phab keeps an accept on the reviewer row across diff updates, so the
      // re-request is aimed at the other reviewers, not the one who accepted.
      const { pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        reRequested('accept'),
        loginByPhid,
      );
      expect(pending).toEqual([]);
    });

    it('emits no pending for the re-request when the revision is not in needs-review', () => {
      const { pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'changes-planned' },
        reRequested('inline'),
        loginByPhid,
      );
      expect(pending).toEqual([]);
    });
  });

  describe('project tag as a reviewer (reviewer group)', () => {
    // When a Phab project is added as a reviewer (reviewer-group pattern), the
    // revision's reviewer ops carry the project's PHID, not individual member
    // PHIDs. Pending must surface under the project slug; a member acting
    // satisfies the project's request and gets attributed in the sample.
    const projectPhid = 'PHID-PROJ-newtabaaaaaaaaaaaaaa';
    const aliceUserPhid = 'PHID-USER-revieweraaaaaaaaaaaaa';
    const enrichedLogins = new Map<string, string>([
      ...loginByPhid,
      [projectPhid, 'home-newtab-reviewers'],
    ]);

    it('emits pending under the project slug when only the project is requested', () => {
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: { operations: [{ operation: 'add', phid: projectPhid }] },
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
        },
      );
      expect(samples).toEqual([]);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        source: 'phab',
        reviewer: 'home-newtab-reviewers',
        requestedAt: new Date(1_761_000_000 * 1000).toISOString(),
      });
    });

    it('attributes the sample to the acting member and surfaces the project as accepted-by-team', () => {
      // Project is the only requested reviewer; alice (a member) accepts but
      // the revision stays in needs-review (something/someone else is still
      // blocking). The sample is attributed to alice (not the project) using
      // the project's request timestamp, AND the project still emits a pending
      // entry flagged acceptedByTeam: true so the UI can surface "we did our
      // part, waiting on others" as a lower-priority row.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: { operations: [{ operation: 'add', phid: projectPhid }] },
        }),
        mkTransaction({
          id: 2,
          type: 'accept',
          authorPhid: aliceUserPhid,
          dateCreated: 1_761_007_200,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid, aliceUserPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
          projectMembers: new Map([[projectPhid, new Set([aliceUserPhid])]]),
        },
      );
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({
        source: 'phab',
        reviewer: 'alice',
        requestedAt: new Date(1_761_000_000 * 1000).toISOString(),
        firstActionAt: new Date(1_761_007_200 * 1000).toISOString(),
      });
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        source: 'phab',
        reviewer: 'home-newtab-reviewers',
        requestedAt: new Date(1_761_000_000 * 1000).toISOString(),
        acceptedByTeam: true,
      });
    });

    it('drops the project pending entry once the revision moves out of needs-review', () => {
      // Same shape as the prior test, but the revision has already transitioned
      // to a non-blocking status (accepted, published, abandoned). Nothing to
      // surface — not even as accepted-by-team, since the broader review is
      // resolved. The reviewerIsBlocking gate suppresses pending emission for
      // every status other than needs-review.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: { operations: [{ operation: 'add', phid: projectPhid }] },
        }),
        mkTransaction({
          id: 2,
          type: 'accept',
          authorPhid: aliceUserPhid,
          dateCreated: 1_761_007_200,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'accepted' },
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid, aliceUserPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
          projectMembers: new Map([[projectPhid, new Set([aliceUserPhid])]]),
        },
      );
      expect(samples).toHaveLength(1);
      expect(samples[0]?.reviewer).toBe('alice');
      expect(pending).toEqual([]);
    });

    it('drops project-tagged revisions whose author is not on the team', () => {
      // Author gate still applies: no samples or pending for a non-member's
      // revision, even when the team's project is the requested reviewer.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-outsideauthoraaaaaa',
          dateCreated: 1_761_000_000,
          fields: { operations: [{ operation: 'add', phid: projectPhid }] },
        }),
      ];
      const outsideRevision: PhabRevision = {
        ...revision(),
        authorPhid: 'PHID-USER-outsideauthoraaaaaa',
        status: 'needs-review',
      };
      const { samples, pending } = extractSamplesFromTransactions(
        outsideRevision,
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
        },
      );
      expect(samples).toEqual([]);
      expect(pending).toEqual([]);
    });

    it('does not double-attribute when both the project and an individual member are requested', () => {
      // Both project and alice are requested. Alice accepts. Expect a single
      // sample (alice's) and no pending entry for alice as an individual.
      // The project still emits an acceptedByTeam pending entry while the
      // revision is in needs-review — alice's accept satisfies both her own
      // request and the project's, but the broader review is still blocking
      // on someone else.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: {
            operations: [
              { operation: 'add', phid: projectPhid },
              { operation: 'add', phid: aliceUserPhid },
            ],
          },
        }),
        mkTransaction({
          id: 2,
          type: 'accept',
          authorPhid: aliceUserPhid,
          dateCreated: 1_761_007_200,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid, aliceUserPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
          projectMembers: new Map([[projectPhid, new Set([aliceUserPhid])]]),
        },
      );
      expect(samples).toHaveLength(1);
      expect(samples[0]?.reviewer).toBe('alice');
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        source: 'phab',
        reviewer: 'home-newtab-reviewers',
        acceptedByTeam: true,
      });
    });

    it('flags acceptedByTeam when a member who already commented later accepts', () => {
      // A member's earlier comment satisfies the actor's emitted slot for
      // sample emission, but a later accept by the same member must still
      // promote the project to acceptedByTeam. Real-world example: a
      // reviewer leaves an inline comment, then comes back the next day and
      // accepts. Pre-fix this would have flagged from the comment alone;
      // a naive fix that only updates acceptedProjects when emitted.has is
      // false would miss the accept entirely.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: { operations: [{ operation: 'add', phid: projectPhid }] },
        }),
        mkTransaction({
          id: 2,
          type: 'comment',
          authorPhid: aliceUserPhid,
          dateCreated: 1_761_003_600,
        }),
        mkTransaction({
          id: 3,
          type: 'accept',
          authorPhid: aliceUserPhid,
          dateCreated: 1_761_007_200,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid, aliceUserPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
          projectMembers: new Map([[projectPhid, new Set([aliceUserPhid])]]),
        },
      );
      // Sample is anchored on the FIRST action (the comment), as before.
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({
        reviewer: 'alice',
        firstActionAt: new Date(1_761_003_600 * 1000).toISOString(),
      });
      // Even though emitted was set from the comment, the later accept
      // promotes the project to acceptedByTeam.
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        reviewer: 'home-newtab-reviewers',
        acceptedByTeam: true,
      });
    });

    it('does not flag acceptedByTeam when the member only commented (no accept)', () => {
      // A member commenting satisfies the time-to-first-action sample for the
      // project, but the team has not actually accepted the revision —
      // surfacing it as "Accepted by us · waiting on others" would be wrong.
      // The project's pending entry stays dropped (matches pre-flag behavior:
      // any reviewer action resolves the project's pending request for the
      // backlog view), so the revision doesn't get stranded as a regular
      // pending entry either.
      const txs: PhabTransaction[] = [
        mkTransaction({
          id: 1,
          type: 'reviewers',
          authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
          dateCreated: 1_761_000_000,
          fields: { operations: [{ operation: 'add', phid: projectPhid }] },
        }),
        mkTransaction({
          id: 2,
          type: 'comment',
          authorPhid: aliceUserPhid,
          dateCreated: 1_761_007_200,
        }),
      ];
      const { samples, pending } = extractSamplesFromTransactions(
        { ...revision(), status: 'needs-review' },
        txs,
        enrichedLogins,
        {
          allowedReviewerPhids: new Set([projectPhid, aliceUserPhid]),
          allowedAuthorPhids: new Set(['PHID-USER-authoraaaaaaaaaaaaaa']),
          projectMembers: new Map([[projectPhid, new Set([aliceUserPhid])]]),
        },
      );
      expect(samples).toHaveLength(1);
      expect(samples[0]?.reviewer).toBe('alice');
      expect(pending).toEqual([]);
    });
  });
});

describe('extractLandingFromTransactions', () => {
  const authorPhid = 'PHID-USER-authoraaaaaaaaaaaaaa';
  const reviewerA = 'PHID-USER-revieweraaaaaaaaaaaaa';
  const reviewerB = 'PHID-USER-reviewerbbbbbbbbbbbbb';

  it('returns null when the revision never reached published status', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid,
        dateCreated: 1_761_000_000,
        fields: { operations: [{ operation: 'add', phid: reviewerA }] },
      }),
      mkTransaction({
        id: 2,
        type: 'comment',
        authorPhid: reviewerA,
        dateCreated: 1_761_003_600,
      }),
    ];
    const revisionCreatedAt = 1_760_990_000;
    expect(
      extractLandingFromTransactions(revision(), txs, loginByPhid, revisionCreatedAt),
    ).toBeNull();
  });

  it('returns null when the revision was abandoned, not landed', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'abandon',
        authorPhid,
        dateCreated: 1_761_500_000,
      }),
    ];
    expect(extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000)).toBeNull();
  });

  it('emits a landing when a close transaction fires (Phab signals land via close, not status→published)', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'reviewers',
        authorPhid,
        dateCreated: 1_761_000_100,
        fields: { operations: [{ operation: 'add', phid: reviewerA }] },
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: reviewerA,
        dateCreated: 1_761_003_600,
      }),
      mkTransaction({
        id: 3,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_100_000,
      }),
    ];
    const createdAt = 1_761_000_000;
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, createdAt);
    expect(landing).not.toBeNull();
    expect(landing).toMatchObject({
      source: 'phab',
      id: 'PHID-DREV-abcdefghijklmnopqrst',
      revisionId: 234_567,
      author: 'author-user',
      createdAt: new Date(createdAt * 1000).toISOString(),
      firstReviewAt: new Date(1_761_003_600 * 1000).toISOString(),
      landedAt: new Date(1_761_100_000 * 1000).toISOString(),
      reviewRounds: 1,
    });
  });

  it('counts reviewRounds as 1 + number of request-changes transactions', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'request-changes',
        authorPhid: reviewerA,
        dateCreated: 1_761_010_000,
      }),
      mkTransaction({
        id: 2,
        type: 'request-changes',
        authorPhid: reviewerB,
        dateCreated: 1_761_020_000,
      }),
      mkTransaction({
        id: 3,
        type: 'accept',
        authorPhid: reviewerA,
        dateCreated: 1_761_030_000,
      }),
      mkTransaction({
        id: 4,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_040_000,
      }),
    ];
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000);
    expect(landing?.reviewRounds).toBe(3);
    expect(landing?.firstReviewAt).toBe(new Date(1_761_010_000 * 1000).toISOString());
  });

  it('returns firstReviewAt=null when no non-author reviewer action exists before land', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_100_000,
      }),
    ];
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000);
    expect(landing).not.toBeNull();
    expect(landing?.firstReviewAt).toBeNull();
    expect(landing?.reviewRounds).toBe(1);
  });

  it("ignores the author's own reviewer-type transactions when deciding firstReviewAt", () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'comment',
        authorPhid,
        dateCreated: 1_761_001_000,
      }),
      mkTransaction({
        id: 2,
        type: 'accept',
        authorPhid: reviewerA,
        dateCreated: 1_761_050_000,
      }),
      mkTransaction({
        id: 3,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_060_000,
      }),
    ];
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000);
    expect(landing?.firstReviewAt).toBe(new Date(1_761_050_000 * 1000).toISOString());
  });

  it('uses the earliest close transaction when a revision reopens and re-lands', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_100_000,
      }),
      mkTransaction({
        id: 2,
        type: 'reopen',
        authorPhid,
        dateCreated: 1_761_200_000,
      }),
      mkTransaction({
        id: 3,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_300_000,
      }),
    ];
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000);
    expect(landing?.landedAt).toBe(new Date(1_761_100_000 * 1000).toISOString());
  });

  it('returns null when the author is not in allowedAuthorPhids', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'accept',
        authorPhid: reviewerA,
        dateCreated: 1_761_050_000,
      }),
      mkTransaction({
        id: 2,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_100_000,
      }),
    ];
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000, {
      allowedAuthorPhids: new Set(['PHID-USER-someoneelseaaaaaaaaa']),
    });
    expect(landing).toBeNull();
  });

  it('emits the landing when the author is in allowedAuthorPhids', () => {
    const txs: PhabTransaction[] = [
      mkTransaction({
        id: 1,
        type: 'accept',
        authorPhid: reviewerA,
        dateCreated: 1_761_050_000,
      }),
      mkTransaction({
        id: 2,
        type: 'close',
        authorPhid,
        dateCreated: 1_761_100_000,
      }),
    ];
    const landing = extractLandingFromTransactions(revision(), txs, loginByPhid, 1_761_000_000, {
      allowedAuthorPhids: new Set([authorPhid]),
    });
    expect(landing).not.toBeNull();
    expect(landing?.author).toBe('author-user');
  });
});

describe('fetchPhabSamples', () => {
  it('orchestrates project lookup, revision search, and transaction extraction', async () => {
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        const constraints = (params as { constraints: Record<string, unknown> }).constraints;
        // Recent-updates query uses modifiedStart; open-state query uses statuses.
        // Return the revision only for the recent query so we don't double-extract.
        if ('modifiedStart' in constraints) {
          return {
            data: [
              {
                id: 1,
                phid: 'PHID-DREV-abcdefghijklmnopqrst',
                fields: {
                  authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                  dateModified: 1_761_000_000,
                },
              },
            ],
            cursor: { after: null },
          };
        }
        return { data: [], cursor: { after: null } };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-aaaaaaaaaaaaaaaaaaaa',
              type: 'reviewers',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_761_000_000,
              fields: {
                operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
              },
            },
            {
              id: 2,
              phid: 'PHID-XACT-bbbbbbbbbbbbbbbbbbbb',
              type: 'accept',
              authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
              dateCreated: 1_761_007_200,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: 'PHID-USER-authoraaaaaaaaaaaaaa', fields: { username: 'author-user' } },
            { phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const client: ConduitClient = { call };

    const { samples, revisionPhidsSeen } = await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });

    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ source: 'phab', reviewer: 'alice' });
    expect(revisionPhidsSeen).toEqual(['PHID-DREV-abcdefghijklmnopqrst']);
    expect(call).toHaveBeenCalledWith(
      'project.search',
      expect.objectContaining({
        constraints: { slugs: ['home-newtab-reviewers'] },
        attachments: { members: true },
      }),
    );
    expect(call).toHaveBeenCalledWith(
      'differential.revision.search',
      expect.objectContaining({
        constraints: expect.objectContaining({
          reviewerPHIDs: expect.arrayContaining([
            'PHID-USER-authoraaaaaaaaaaaaaa',
            'PHID-USER-revieweraaaaaaaaaaaaa',
          ]) as unknown,
          modifiedStart: expect.any(Number) as number,
        }) as unknown,
      }),
    );
    // Open-state query runs too, constrained by status instead of modifiedStart.
    // It must include all three open statuses — needs-review is the only one
    // that still blocks the reviewer, but changes-planned and needs-revision
    // must also be refetched so follow-up accept/request-changes/close
    // transactions on paused revisions still land as completed samples.
    expect(call).toHaveBeenCalledWith(
      'differential.revision.search',
      expect.objectContaining({
        constraints: expect.objectContaining({
          reviewerPHIDs: expect.arrayContaining([
            'PHID-USER-authoraaaaaaaaaaaaaa',
            'PHID-USER-revieweraaaaaaaaaaaaa',
          ]) as unknown,
          statuses: expect.arrayContaining([
            'needs-review',
            'changes-planned',
            'needs-revision',
          ]) as unknown,
        }) as unknown,
      }),
    );
  });

  it('discovers pending requests on stale-but-open revisions via the open-state query', async () => {
    // Revision was modified months ago (outside modifiedStart) but is still
    // needs-review. Only the open-state query should surface it. Alice is
    // pending because she was added as a reviewer and never acted.
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        const constraints = (params as { constraints: Record<string, unknown> }).constraints;
        // Recent query returns nothing; open-state query returns the stale revision.
        if ('statuses' in constraints) {
          return {
            data: [
              {
                id: 99,
                phid: 'PHID-DREV-stalebutopenxxxxxxxx',
                fields: {
                  authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                  dateModified: 1_761_000_000,
                },
              },
            ],
            cursor: { after: null },
          };
        }
        return { data: [], cursor: { after: null } };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-pendingxxxxxxxxxxxxx',
              type: 'reviewers',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_750_000_000,
              fields: {
                operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
              },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [{ phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } }],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const client: ConduitClient = { call };

    const { samples, pending } = await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
    });

    expect(samples).toEqual([]);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      source: 'phab',
      id: 'PHID-DREV-stalebutopenxxxxxxxx',
      revisionId: 99,
      reviewer: 'alice',
    });
  });

  it('dedupes revisions that appear in both the recent-updates and open-state queries', async () => {
    // The same revision shows up in both queries → transactions fetched once,
    // sample emitted once.
    let transactionCallCount = 0;
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 7,
              phid: 'PHID-DREV-dupeaaaaaaaaaaaaaaaa',
              fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: 1_761_000_000 },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        transactionCallCount += 1;
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-aaaaaaaaaaaaaaaaaaaa',
              type: 'reviewers',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_761_000_000,
              fields: {
                operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
              },
            },
            {
              id: 2,
              phid: 'PHID-XACT-bbbbbbbbbbbbbbbbbbbb',
              type: 'accept',
              authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
              dateCreated: 1_761_007_200,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [{ phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } }],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const { samples } = await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });

    expect(samples).toHaveLength(1);
    expect(transactionCallCount).toBe(1);
  });

  it('throws when no project slug resolves', async () => {
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });
    await expect(
      fetchPhabSamples({
        client: { call },
        projectSlugs: ['nonexistent'],
        lookbackDays: 21,
        now: new Date('2026-04-20T12:00:00Z'),
      }),
    ).rejects.toThrow(/nonexistent/);
  });

  it('throws when the resolved projects have no members', async () => {
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-emptyaaaaaaaaaaaaaaa',
              attachments: { members: { members: [] } },
            },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    await expect(
      fetchPhabSamples({
        client: { call },
        projectSlugs: ['empty-group'],
        lookbackDays: 21,
        now: new Date('2026-04-20T12:00:00Z'),
      }),
    ).rejects.toThrow(/members/);
  });

  it('unions reviewer phids across multiple project slugs and dedupes', async () => {
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-aaaaaaaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
                  ],
                },
              },
            },
            {
              phid: 'PHID-PROJ-bbbbbbbbbbbbbbbbbbbb',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
                    { phid: 'PHID-USER-outsidereviewerccccc' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        const p = params as { constraints: { reviewerPHIDs: string[] } };
        // The query unions individual member PHIDs *and* the project PHIDs
        // themselves so revisions where the project tag was added as a
        // reviewer group are also fetched. Members deduped across slugs.
        expect([...p.constraints.reviewerPHIDs].sort()).toEqual([
          'PHID-PROJ-aaaaaaaaaaaaaaaaaaaa',
          'PHID-PROJ-bbbbbbbbbbbbbbbbbbbb',
          'PHID-USER-outsidereviewerccccc',
          'PHID-USER-revieweraaaaaaaaaaaaa',
          'PHID-USER-reviewerbbbbbbbbbbbbb',
        ]);
        return { data: [], cursor: { after: null } };
      }
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['slug-a', 'slug-b'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(call).toHaveBeenCalledWith(
      'project.search',
      expect.objectContaining({
        constraints: { slugs: ['slug-a', 'slug-b'] },
        attachments: { members: true },
      }),
    );
  });

  it('passes limit=100 on transaction.search to max out pagination per call', async () => {
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-aaaaaaaaaaaaaaaaaaaa',
              fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: 1_761_000_000 },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') return { data: [], cursor: { after: null } };
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(call).toHaveBeenCalledWith(
      'transaction.search',
      expect.objectContaining({ limit: 100 }),
    );
  });

  it('scopes the open-state revision query with a modifiedStart bound', async () => {
    const openQueryConstraints: Record<string, unknown>[] = [];
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        const constraints = (params as { constraints: Record<string, unknown> }).constraints;
        if ('statuses' in constraints) openQueryConstraints.push(constraints);
        return { data: [], cursor: { after: null } };
      }
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(openQueryConstraints).toHaveLength(1);
    // The open-state query must now also carry modifiedStart — broader than
    // the recent-updates query's 3-day bound, but not unbounded.
    const openConstraints = openQueryConstraints[0]!;
    expect(openConstraints).toHaveProperty('modifiedStart');
    expect(typeof openConstraints.modifiedStart).toBe('number');
    // 90-day scope: ~7.776 million seconds. Assert it's within the 90-day
    // ballpark so we notice if the bound is silently widened or removed.
    const recentBound = Math.floor(new Date('2026-04-20T12:00:00Z').getTime() / 1000 - 3 * 86_400);
    expect(openConstraints.modifiedStart).toBeLessThan(recentBound);
    const ninetyDayBound = Math.floor(
      new Date('2026-04-20T12:00:00Z').getTime() / 1000 - 180 * 86_400,
    );
    expect(openConstraints.modifiedStart).toBeGreaterThan(ninetyDayBound);
  });

  it('skips transaction.search for cached revisions unchanged since cache creation', async () => {
    const transactionSearchCalls: string[] = [];
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-cachedaaaaaaaaaaaaaaa',
              fields: {
                authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                // Unchanged since cache creation (cacheCreatedAt below) → reuse.
                dateModified: 1_760_000_000,
              },
            },
            {
              id: 2,
              phid: 'PHID-DREV-freshaaaaaaaaaaaaaaaa',
              fields: {
                authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                dateModified: 1_760_000_000,
              },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        const p = params as { objectIdentifier: string };
        transactionSearchCalls.push(p.objectIdentifier);
        return { data: [], cursor: { after: null } };
      }
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });

    const cached: PhabTransaction = {
      id: 99,
      phid: 'PHID-XACT-cacheaaaaaaaaaaaaaa',
      type: 'comment',
      authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
      dateCreated: 1_760_000_000,
      fields: {},
    };
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
      resumeCache: {
        createdAt: 1_761_000_000, // strictly after the revisions' dateModified
        transactionsByRevisionPhid: new Map([['PHID-DREV-cachedaaaaaaaaaaaaaaa', [cached]]]),
      },
    });

    // Only the uncached revision should have hit transaction.search.
    expect(transactionSearchCalls).toEqual(['PHID-DREV-freshaaaaaaaaaaaaaaaa']);
  });

  it('fires onRevisionProcessed for every revision, distinguishing cache hits from fresh fetches', async () => {
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-cachedaaaaaaaaaaaaaaa',
              fields: {
                authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                dateModified: 1_760_000_000,
              },
            },
            {
              id: 2,
              phid: 'PHID-DREV-freshaaaaaaaaaaaaaaaa',
              fields: {
                authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                dateModified: 1_760_000_000,
              },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') return { data: [], cursor: { after: null } };
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });

    const cached: PhabTransaction = {
      id: 99,
      phid: 'PHID-XACT-cacheaaaaaaaaaaaaaa',
      type: 'comment',
      authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
      dateCreated: 1_760_000_000,
      fields: {},
    };

    const events: { phid: string; cached: boolean; index: number; total: number }[] = [];
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
      resumeCache: {
        createdAt: 1_761_000_000,
        transactionsByRevisionPhid: new Map([['PHID-DREV-cachedaaaaaaaaaaaaaaa', [cached]]]),
      },
      onRevisionProcessed: (event) => {
        events.push(event);
      },
    });

    expect(events).toHaveLength(2);
    expect(events).toEqual([
      { phid: 'PHID-DREV-cachedaaaaaaaaaaaaaaa', cached: true, index: 0, total: 2 },
      { phid: 'PHID-DREV-freshaaaaaaaaaaaaaaaa', cached: false, index: 1, total: 2 },
    ]);
  });

  it('re-fetches a cached revision that has been modified since cache creation', async () => {
    const transactionSearchCalls: string[] = [];
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-changedaaaaaaaaaaaaa',
              fields: {
                authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                // Modified AFTER cache creation → must re-fetch, not reuse.
                dateModified: 1_762_000_000,
              },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        const p = params as { objectIdentifier: string };
        transactionSearchCalls.push(p.objectIdentifier);
        return { data: [], cursor: { after: null } };
      }
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });

    const staleCache: PhabTransaction = {
      id: 1,
      phid: 'PHID-XACT-staleaaaaaaaaaaaaaa',
      type: 'comment',
      authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
      dateCreated: 1_760_000_000,
      fields: {},
    };
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
      resumeCache: {
        createdAt: 1_761_000_000, // BEFORE the revision's dateModified
        transactionsByRevisionPhid: new Map([['PHID-DREV-changedaaaaaaaaaaaaa', [staleCache]]]),
      },
    });

    expect(transactionSearchCalls).toEqual(['PHID-DREV-changedaaaaaaaaaaaaa']);
  });

  // Shared roster (author + alice) for the fresh-fetch-cap tests below.
  const capRosterResponse = {
    data: [
      {
        phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
        attachments: {
          members: {
            members: [
              { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
              { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
            ],
          },
        },
      },
    ],
  };

  // Builds a Conduit mock that returns the given revisions from the
  // recent-updates query (open-state query stays empty to avoid dupes).
  // transaction.search records each objectIdentifier it sees and returns that
  // revision's wire transactions (default empty), so a test can assert exactly
  // which revisions triggered a fresh fetch.
  const buildCapClient = (
    revisions: readonly {
      phid: string;
      id: number;
      dateModified: number;
      wireTransactions?: unknown[];
      // Response the real Conduit client receives for this revision's
      // transaction.search, so failures carry the client's own error type.
      wireFailure?: () => Response;
    }[],
  ): { client: ConduitClient; transactionSearchCalls: string[] } => {
    const transactionSearchCalls: string[] = [];
    const call = vi.fn(async (method: string, p: unknown): Promise<unknown> => {
      if (method === 'project.search') return capRosterResponse;
      if (method === 'differential.revision.search') {
        const constraints = (p as { constraints: Record<string, unknown> }).constraints;
        if ('statuses' in constraints) return { data: [], cursor: { after: null } };
        return {
          data: revisions.map((r) => ({
            id: r.id,
            phid: r.phid,
            fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: r.dateModified },
          })),
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        const objectIdentifier = (p as { objectIdentifier: string }).objectIdentifier;
        transactionSearchCalls.push(objectIdentifier);
        const rev = revisions.find((r) => r.phid === objectIdentifier);
        const wireFailure = rev?.wireFailure;
        if (wireFailure !== undefined) {
          return createConduitClient({
            endpoint: 'https://phab.example/api',
            apiToken: 'cli-abc123',
            fetchFn: (() => Promise.resolve(wireFailure())) as unknown as typeof fetch,
          }).call(method, { objectIdentifier });
        }
        return { data: rev?.wireTransactions ?? [], cursor: { after: null } };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: 'PHID-USER-authoraaaaaaaaaaaaaa', fields: { username: 'author-user' } },
            { phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    return { client: { call }, transactionSearchCalls };
  };

  it('caps fresh transaction.search calls at maxFreshTransactionFetches', async () => {
    const { client, transactionSearchCalls } = buildCapClient([
      { phid: 'PHID-DREV-cap1aaaaaaaaaaaaaaaa', id: 1, dateModified: 1_761_000_300 },
      { phid: 'PHID-DREV-cap2aaaaaaaaaaaaaaaa', id: 2, dateModified: 1_761_000_200 },
      { phid: 'PHID-DREV-cap3aaaaaaaaaaaaaaaa', id: 3, dateModified: 1_761_000_100 },
    ]);

    await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
      maxFreshTransactionFetches: 2,
    });

    expect(transactionSearchCalls).toHaveLength(2);
  });

  it('fetches the most-recently-modified revisions first when capped', async () => {
    // Deliberately supplied out of dateModified order: middle, oldest, newest.
    const { client, transactionSearchCalls } = buildCapClient([
      { phid: 'PHID-DREV-mid0aaaaaaaaaaaaaaaa', id: 2, dateModified: 1_761_000_200 },
      { phid: 'PHID-DREV-old0aaaaaaaaaaaaaaaa', id: 3, dateModified: 1_761_000_100 },
      { phid: 'PHID-DREV-new0aaaaaaaaaaaaaaaa', id: 1, dateModified: 1_761_000_300 },
    ]);

    await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
      maxFreshTransactionFetches: 1,
    });

    expect(transactionSearchCalls).toEqual(['PHID-DREV-new0aaaaaaaaaaaaaaaa']);
  });

  it('serves capped-out revisions from stale cache instead of refetching', async () => {
    // Both revisions were modified AFTER the cache was created, so each would
    // normally be refetched. With a cap of 1, only the newest is fetched fresh;
    // the older one carries its (stale) cached transactions into extraction
    // rather than triggering a transaction.search.
    const { client, transactionSearchCalls } = buildCapClient([
      { phid: 'PHID-DREV-fresh0aaaaaaaaaaaaaa', id: 1, dateModified: 1_762_000_300 },
      { phid: 'PHID-DREV-stale0aaaaaaaaaaaaaa', id: 2, dateModified: 1_762_000_100 },
    ]);
    const cachedAdd: PhabTransaction = {
      id: 1,
      phid: 'PHID-XACT-addaaaaaaaaaaaaaaaa',
      type: 'reviewers',
      authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
      dateCreated: 1_760_000_000,
      fields: { operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }] },
    };
    const cachedAccept: PhabTransaction = {
      id: 2,
      phid: 'PHID-XACT-accaaaaaaaaaaaaaaaa',
      type: 'accept',
      authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
      dateCreated: 1_760_007_200,
      fields: {},
    };

    const { samples } = await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
      maxFreshTransactionFetches: 1,
      resumeCache: {
        createdAt: 1_761_000_000, // before both revisions' dateModified
        transactionsByRevisionPhid: new Map([
          ['PHID-DREV-stale0aaaaaaaaaaaaaa', [cachedAdd, cachedAccept]],
        ]),
      },
    });

    // Only the newest revision hit the wire; the older came from stale cache.
    expect(transactionSearchCalls).toEqual(['PHID-DREV-fresh0aaaaaaaaaaaaaa']);
    // The stale-cached transactions still produced a completed sample.
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      source: 'phab',
      id: 'PHID-DREV-stale0aaaaaaaaaaaaaa',
      reviewer: 'alice',
    });
  });

  it('returns every revision in revisionPhidsSeen regardless of the cap', async () => {
    const { client } = buildCapClient([
      { phid: 'PHID-DREV-seen1aaaaaaaaaaaaaaa', id: 1, dateModified: 1_761_000_300 },
      { phid: 'PHID-DREV-seen2aaaaaaaaaaaaaaa', id: 2, dateModified: 1_761_000_200 },
      { phid: 'PHID-DREV-seen3aaaaaaaaaaaaaaa', id: 3, dateModified: 1_761_000_100 },
    ]);

    const { revisionPhidsSeen } = await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
      maxFreshTransactionFetches: 1,
    });

    expect([...revisionPhidsSeen].sort()).toEqual([
      'PHID-DREV-seen1aaaaaaaaaaaaaaa',
      'PHID-DREV-seen2aaaaaaaaaaaaaaa',
      'PHID-DREV-seen3aaaaaaaaaaaaaaa',
    ]);
  });

  it('fetches transactions for every revision when no cap is set', async () => {
    const { client, transactionSearchCalls } = buildCapClient([
      { phid: 'PHID-DREV-all1aaaaaaaaaaaaaaaa', id: 1, dateModified: 1_761_000_300 },
      { phid: 'PHID-DREV-all2aaaaaaaaaaaaaaaa', id: 2, dateModified: 1_761_000_200 },
      { phid: 'PHID-DREV-all3aaaaaaaaaaaaaaaa', id: 3, dateModified: 1_761_000_100 },
    ]);

    await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 3,
      now: new Date('2026-04-20T12:00:00Z'),
    });

    expect(transactionSearchCalls).toHaveLength(3);
  });

  it('skips a revision whose transaction.search faults and still collects the others', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { client, transactionSearchCalls } = buildCapClient([
      {
        phid: 'PHID-DREV-fault0aaaaaaaaaaaaaa',
        id: 777,
        dateModified: 1_761_000_300,
        wireFailure: phpFault,
      },
      {
        phid: 'PHID-DREV-good00aaaaaaaaaaaaaa',
        id: 2,
        dateModified: 1_761_000_200,
        wireTransactions: [
          {
            id: 1,
            phid: 'PHID-XACT-addaaaaaaaaaaaaaaaa',
            type: 'reviewers',
            authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
            dateCreated: 1_760_000_000,
            fields: { operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }] },
          },
          {
            id: 2,
            phid: 'PHID-XACT-accaaaaaaaaaaaaaaaa',
            type: 'accept',
            authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
            dateCreated: 1_760_007_200,
            fields: {},
          },
        ],
      },
    ]);

    try {
      const { samples, revisionPhidsSeen } = await fetchPhabSamples({
        client,
        projectSlugs: ['home-newtab-reviewers'],
        lookbackDays: 3,
        now: new Date('2026-04-20T12:00:00Z'),
      });

      expect(transactionSearchCalls).toHaveLength(2);
      expect(samples.map((sample) => sample.id)).toEqual(['PHID-DREV-good00aaaaaaaaaaaaaa']);
      // Not "seen", so the caller prunes its cache entry and the next run retries.
      expect(revisionPhidsSeen).toEqual(['PHID-DREV-good00aaaaaaaaaaaaaa']);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('D777'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('extracts a faulting revision from its stale cache entry when one exists', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { client } = buildCapClient([
      {
        phid: 'PHID-DREV-fault0aaaaaaaaaaaaaa',
        id: 777,
        dateModified: 1_762_000_300,
        wireFailure: phpFault,
      },
    ]);
    const cached: PhabTransaction[] = [
      {
        id: 1,
        phid: 'PHID-XACT-addaaaaaaaaaaaaaaaa',
        type: 'reviewers',
        authorPhid: 'PHID-USER-authoraaaaaaaaaaaaaa',
        dateCreated: 1_760_000_000,
        fields: { operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }] },
      },
      {
        id: 2,
        phid: 'PHID-XACT-accaaaaaaaaaaaaaaaa',
        type: 'accept',
        authorPhid: 'PHID-USER-revieweraaaaaaaaaaaaa',
        dateCreated: 1_760_007_200,
        fields: {},
      },
    ];

    try {
      const { samples, revisionPhidsSeen } = await fetchPhabSamples({
        client,
        projectSlugs: ['home-newtab-reviewers'],
        lookbackDays: 3,
        now: new Date('2026-04-20T12:00:00Z'),
        resumeCache: {
          createdAt: 1_761_000_000,
          transactionsByRevisionPhid: new Map([['PHID-DREV-fault0aaaaaaaaaaaaaa', cached]]),
        },
      });

      expect(samples).toHaveLength(1);
      expect(revisionPhidsSeen).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });

  it('aborts when more than five revisions fault, since that is not one bad revision', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { client, transactionSearchCalls } = buildCapClient(
      Array.from({ length: 8 }, (_, index) => ({
        phid: `PHID-DREV-fault${index.toString()}aaaaaaaaaaaaaa`,
        id: index + 1,
        dateModified: 1_761_000_300 - index,
        wireFailure: phpFault,
      })),
    );

    try {
      await expect(
        fetchPhabSamples({
          client,
          projectSlugs: ['home-newtab-reviewers'],
          lookbackDays: 3,
          now: new Date('2026-04-20T12:00:00Z'),
        }),
      ).rejects.toThrow(/Undefined array key/);
      expect(transactionSearchCalls).toHaveLength(6);
    } finally {
      stderr.mockRestore();
    }
  });

  it('still aborts when transaction.search fails at the HTTP level', async () => {
    const { client } = buildCapClient([
      {
        phid: 'PHID-DREV-http00aaaaaaaaaaaaaa',
        id: 1,
        dateModified: 1_761_000_300,
        wireFailure: () => new Response('nope', { status: 406 }),
      },
    ]);

    await expect(
      fetchPhabSamples({
        client,
        projectSlugs: ['home-newtab-reviewers'],
        lookbackDays: 3,
        now: new Date('2026-04-20T12:00:00Z'),
      }),
    ).rejects.toThrow(/status 406/);
  });

  it('invokes onRevisionTransactions after each revision fetched from the wire', async () => {
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-oneaaaaaaaaaaaaaaaaa',
              fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: 1_761_000_000 },
            },
            {
              id: 2,
              phid: 'PHID-DREV-twoaaaaaaaaaaaaaaaaa',
              fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: 1_761_000_000 },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        const p = params as { objectIdentifier: string };
        return {
          data: [
            {
              id: 1,
              phid: `PHID-XACT-${p.objectIdentifier.slice(-4)}`,
              type: 'comment',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_761_000_000,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') return { data: [] };
      throw new Error(`unexpected method ${method}`);
    });
    const progressSink: { phid: string; count: number }[] = [];
    const onProgress = async (phid: string, txs: readonly PhabTransaction[]): Promise<void> => {
      progressSink.push({ phid, count: txs.length });
      return;
    };

    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
      onRevisionTransactions: onProgress,
    });

    expect(progressSink).toEqual([
      { phid: 'PHID-DREV-oneaaaaaaaaaaaaaaaaa', count: 1 },
      { phid: 'PHID-DREV-twoaaaaaaaaaaaaaaaaa', count: 1 },
    ]);
  });

  it('drops reviewers who are not group members', async () => {
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 2,
              phid: 'PHID-DREV-bbbbbbbbbbbbbbbbbbbb',
              fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: 1_761_000_000 },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-aaaaaaaaaaaaaaaaaaaa',
              type: 'reviewers',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_761_000_000,
              fields: {
                operations: [
                  { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  { operation: 'add', phid: 'PHID-USER-outsidereviewerccccc' },
                ],
              },
            },
            {
              id: 2,
              phid: 'PHID-XACT-bbbbbbbbbbbbbbbbbbbb',
              type: 'accept',
              authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
              dateCreated: 1_761_003_600,
              fields: {},
            },
            {
              id: 3,
              phid: 'PHID-XACT-ccccccccccccccccccccc',
              type: 'accept',
              authorPHID: 'PHID-USER-outsidereviewerccccc',
              dateCreated: 1_761_003_600,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } },
            { phid: 'PHID-USER-outsidereviewerccccc', fields: { username: 'charlie' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const { samples } = await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(samples.map((s) => s.reviewer)).toEqual(['alice']);
  });

  it('paginates user.search to pick up users past the first page', async () => {
    const userSearchCalls: { phids: string[]; after: string | undefined }[] = [];
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-aaaaaaaaaaaaaaaaaaaa',
              fields: { authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa', dateModified: 1_761_000_000 },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-aaaaaaaaaaaaaaaaaaaa',
              type: 'reviewers',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_761_000_000,
              fields: {
                operations: [
                  { operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  { operation: 'add', phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
                ],
              },
            },
            {
              id: 2,
              phid: 'PHID-XACT-bbbbbbbbbbbbbbbbbbbb',
              type: 'accept',
              authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
              dateCreated: 1_761_003_600,
              fields: {},
            },
            {
              id: 3,
              phid: 'PHID-XACT-ccccccccccccccccccccc',
              type: 'accept',
              authorPHID: 'PHID-USER-reviewerbbbbbbbbbbbbb',
              dateCreated: 1_761_003_600,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        const p = params as { constraints: { phids: string[] }; after?: string };
        userSearchCalls.push({ phids: p.constraints.phids, after: p.after });
        // Phab splits users across pages. First page reveals alice only; the
        // rest (bob + revision author) land on page 2 behind a cursor.
        if (p.after === undefined) {
          return {
            data: [{ phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } }],
            cursor: { after: 'CURSOR-PAGE-2' },
          };
        }
        return {
          data: [
            { phid: 'PHID-USER-reviewerbbbbbbbbbbbbb', fields: { username: 'bob' } },
            { phid: 'PHID-USER-authoraaaaaaaaaaaaaa', fields: { username: 'author-user' } },
          ],
          cursor: { after: null },
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const { samples } = await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(userSearchCalls.length).toBeGreaterThanOrEqual(2);
    expect(userSearchCalls[1]?.after).toBe('CURSOR-PAGE-2');
    expect(samples.map((s) => s.reviewer).sort()).toEqual(['alice', 'bob']);
  });

  it('chunks user.search input into batches of at most 100 phids', async () => {
    const memberPhids = Array.from(
      { length: 120 },
      (_, index) => `PHID-USER-reviewer${String(index).padStart(11, '0')}`,
    );
    const userSearchBatches: string[][] = [];
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: { members: { members: memberPhids.map((phid) => ({ phid })) } },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        // Emit one revision per member so each authorPhid must be resolved —
        // forces the user.search input list past 100 unique PHIDs.
        return {
          data: memberPhids.map((phid, index) => ({
            id: index + 1,
            phid: `PHID-DREV-${String(index).padStart(20, '0')}`,
            fields: { authorPHID: phid, dateModified: 1_761_000_000 },
          })),
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        return { data: [], cursor: { after: null } };
      }
      if (method === 'user.search') {
        const p = params as { constraints: { phids: string[] } };
        userSearchBatches.push(p.constraints.phids);
        return {
          data: p.constraints.phids.map((phid) => ({
            phid,
            fields: { username: `user-${phid.slice(-6)}` },
          })),
          cursor: { after: null },
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(userSearchBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of userSearchBatches) {
      expect(batch.length).toBeLessThanOrEqual(100);
    }
    const totalResolved = new Set(userSearchBatches.flat());
    expect(totalResolved.size).toBe(memberPhids.length);
  });

  it('emits a landing when conduit returns a status→published transaction with fields.new', async () => {
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-aaaaaaaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-DREV-abcdefghijklmnopqrst',
              fields: {
                authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
                dateCreated: 1_760_900_000,
                dateModified: 1_761_100_000,
              },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            // Reviewer accepts first to produce a firstReviewAt.
            {
              id: 1,
              phid: 'PHID-XACT-DREV-aaaaaaaaaaaaaaaaaaaa',
              type: 'accept',
              authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
              dateCreated: 1_761_003_600,
              fields: {},
            },
            // Author lands via a close transaction (Phab's landed signal).
            {
              id: 2,
              phid: 'PHID-XACT-DREV-bbbbbbbbbbbbbbbbbbbb',
              type: 'close',
              authorPHID: 'PHID-USER-authoraaaaaaaaaaaaaa',
              dateCreated: 1_761_100_000,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: 'PHID-USER-authoraaaaaaaaaaaaaa', fields: { username: 'author-user' } },
            { phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const client: ConduitClient = { call };

    const { landings } = await fetchPhabSamples({
      client,
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });

    expect(landings).toHaveLength(1);
    expect(landings[0]).toMatchObject({
      source: 'phab',
      id: 'PHID-DREV-abcdefghijklmnopqrst',
      revisionId: 1,
      author: 'author-user',
      landedAt: new Date(1_761_100_000 * 1000).toISOString(),
      firstReviewAt: new Date(1_761_003_600 * 1000).toISOString(),
      reviewRounds: 1,
    });
  });

  it('returns teamLogins resolved from the project members, regardless of recent activity', async () => {
    // memberPhids includes both alice (reviewed something) and bob (dormant
    // but still on the team). resolveLogins must cover both so the caller
    // can purge legacy samples by login even for members who never show up
    // in the transaction graph of this fetch window.
    const call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-reviewerbbbbbbbbbbbbb' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        return { data: [], cursor: { after: null } };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } },
            { phid: 'PHID-USER-reviewerbbbbbbbbbbbbb', fields: { username: 'bob' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const { teamLogins } = await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect([...teamLogins].sort()).toEqual(['alice', 'bob']);
  });

  it('drops revisions whose author is not on the team, even when a team reviewer acted', async () => {
    // Revision author is PHID-USER-outsideauthoraaaaaa (non-team); reviewer
    // alice is on the team and accepts. We must not emit a sample or landing.
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: 'PHID-PROJ-newtabaaaaaaaaaaaaaa',
              attachments: {
                members: {
                  members: [
                    { phid: 'PHID-USER-authoraaaaaaaaaaaaaa' },
                    { phid: 'PHID-USER-revieweraaaaaaaaaaaaa' },
                  ],
                },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        const constraints = (params as { constraints: Record<string, unknown> }).constraints;
        if ('modifiedStart' in constraints) {
          return {
            data: [
              {
                id: 42,
                phid: 'PHID-DREV-outsideauthoredxxxxx',
                fields: {
                  authorPHID: 'PHID-USER-outsideauthoraaaaaa',
                  dateModified: 1_761_000_000,
                  dateCreated: 1_761_000_000,
                },
              },
            ],
            cursor: { after: null },
          };
        }
        return { data: [], cursor: { after: null } };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-aaaaaaaaaaaaaaaaaaaa',
              type: 'reviewers',
              authorPHID: 'PHID-USER-outsideauthoraaaaaa',
              dateCreated: 1_761_000_000,
              fields: {
                operations: [{ operation: 'add', phid: 'PHID-USER-revieweraaaaaaaaaaaaa' }],
              },
            },
            {
              id: 2,
              phid: 'PHID-XACT-bbbbbbbbbbbbbbbbbbbb',
              type: 'accept',
              authorPHID: 'PHID-USER-revieweraaaaaaaaaaaaa',
              dateCreated: 1_761_007_200,
              fields: {},
            },
            {
              id: 3,
              phid: 'PHID-XACT-cccccccccccccccccccc',
              type: 'close',
              authorPHID: 'PHID-USER-outsideauthoraaaaaa',
              dateCreated: 1_761_100_000,
              fields: {},
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: 'PHID-USER-outsideauthoraaaaaa', fields: { username: 'outsider' } },
            { phid: 'PHID-USER-revieweraaaaaaaaaaaaa', fields: { username: 'alice' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(result.samples).toEqual([]);
    expect(result.pending).toEqual([]);
    expect(result.landings).toEqual([]);
  });

  it('emits pending under the project slug when a revision is reviewed by the project tag itself', async () => {
    // Reviewer-group pattern: someone added #home-newtab-reviewers as the
    // reviewer; no individual member is on the request. The dashboard's open
    // backlog must still surface this revision, attributed to the project
    // slug. Asserts that:
    //   1. The reviewerPHIDs query constraint includes the project's own PHID
    //      (otherwise Phab won't return the revision at all).
    //   2. teamLogins includes the project slug so legacy purges don't drop
    //      these rows on a follow-up run.
    //   3. The pending entry's `reviewer` is the project slug.
    const projectPhid = 'PHID-PROJ-newtabaaaaaaaaaaaaaa';
    const memberPhid = 'PHID-USER-revieweraaaaaaaaaaaaa';
    const teamAuthorPhid = 'PHID-USER-authoraaaaaaaaaaaaaa';
    const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'project.search') {
        return {
          data: [
            {
              phid: projectPhid,
              fields: { name: 'home-newtab-reviewers', slug: 'home-newtab-reviewers' },
              attachments: {
                members: { members: [{ phid: memberPhid }, { phid: teamAuthorPhid }] },
              },
            },
          ],
        };
      }
      if (method === 'differential.revision.search') {
        const constraints = (params as { constraints: Record<string, unknown> }).constraints;
        const reviewerPHIDs = constraints.reviewerPHIDs;
        // The reviewer-group revision will only come back if the query
        // includes the project PHID itself — that's the bug being fixed.
        if (
          Array.isArray(reviewerPHIDs) &&
          (reviewerPHIDs as readonly string[]).includes(projectPhid) &&
          'modifiedStart' in constraints &&
          !('statuses' in constraints)
        ) {
          return {
            data: [
              {
                id: 555,
                phid: 'PHID-DREV-projectreviewerxxxxx',
                fields: {
                  authorPHID: teamAuthorPhid,
                  dateModified: 1_761_000_000,
                  dateCreated: 1_760_900_000,
                  status: { value: 'needs-review' },
                },
              },
            ],
            cursor: { after: null },
          };
        }
        return { data: [], cursor: { after: null } };
      }
      if (method === 'transaction.search') {
        return {
          data: [
            {
              id: 1,
              phid: 'PHID-XACT-aaaaaaaaaaaaaaaaaaaa',
              type: 'reviewers',
              authorPHID: teamAuthorPhid,
              dateCreated: 1_761_000_000,
              fields: { operations: [{ operation: 'add', phid: projectPhid }] },
            },
          ],
          cursor: { after: null },
        };
      }
      if (method === 'user.search') {
        return {
          data: [
            { phid: teamAuthorPhid, fields: { username: 'author-user' } },
            { phid: memberPhid, fields: { username: 'alice' } },
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const { pending, teamLogins } = await fetchPhabSamples({
      client: { call },
      projectSlugs: ['home-newtab-reviewers'],
      lookbackDays: 21,
      now: new Date('2026-04-20T12:00:00Z'),
    });
    expect(call).toHaveBeenCalledWith(
      'project.search',
      expect.objectContaining({
        attachments: { members: true },
      }),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      source: 'phab',
      reviewer: 'home-newtab-reviewers',
      revisionId: 555,
    });
    expect(teamLogins.has('home-newtab-reviewers')).toBe(true);
  });
});

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

// Phabricator answers HTTP 200 with a PHP fault in error_info when it cannot
// render one specific revision's transactions.
const phpFault = (): Response =>
  jsonResponse({ result: null, error_info: 'Undefined array key ""' });

describe('createConduitClient', () => {
  it('serializes nested params in PHP-bracket form alongside api.token', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ result: { data: [] } }));
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await client.call('project.search', { constraints: { slugs: ['home-newtab-reviewers'] } });

    expect(fetchFn).toHaveBeenCalledWith(
      'https://phab.example/api/project.search',
      expect.objectContaining({ method: 'POST' }),
    );
    const firstCall = fetchFn.mock.calls[0] as unknown as [string, { body: URLSearchParams }];
    const init = firstCall[1];
    expect(init.body.get('api.token')).toBe('cli-abc123');
    expect(init.body.get('constraints[slugs][0]')).toBe('home-newtab-reviewers');
    expect(init.body.get('params')).toBeNull();
  });

  it('serializes numeric params and arrays of PHIDs', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ result: { data: [], cursor: { after: null } } }),
    );
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await client.call('differential.revision.search', {
      constraints: { projects: ['PHID-PROJ-aaa'], modifiedStart: 1_761_000_000 },
      order: 'newest',
    });

    const firstCall = fetchFn.mock.calls[0] as unknown as [string, { body: URLSearchParams }];
    const init = firstCall[1];
    expect(init.body.get('constraints[projects][0]')).toBe('PHID-PROJ-aaa');
    expect(init.body.get('constraints[modifiedStart]')).toBe('1761000000');
    expect(init.body.get('order')).toBe('newest');
  });

  it('surfaces Conduit error_info as a thrown error', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ result: null, error_info: 'Session key is not present.' }),
    );
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-bad',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.call('project.search', {})).rejects.toThrow(/Session key is not present/);
  });

  it('retries on HTTP 429 with Retry-After before giving up', async () => {
    const sleeps: number[] = [];
    const sleepFn = vi.fn(async (ms: number) => {
      sleeps.push(ms);
    });
    let attempt = 0;
    const fetchFn = vi.fn(async () => {
      attempt += 1;
      if (attempt < 3) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '1' },
        });
      }
      return jsonResponse({ result: { data: [] } });
    });
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn,
    });

    await client.call('project.search', {});
    expect(attempt).toBe(3);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('backs off exponentially on HTTP 503 even when Retry-After is 0', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const fetchFn = vi.fn(async () => {
      attempt += 1;
      return attempt < 3
        ? new Response('backend read error', { status: 503, headers: { 'Retry-After': '0' } })
        : jsonResponse({ result: { data: [] } });
    });
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    await expect(client.call('transaction.search', {})).resolves.toEqual({ data: [] });
    expect(sleeps).toEqual([2000, 4000]);
  });

  it('throttles successive calls to stay under the min interval', async () => {
    const sleeps: number[] = [];
    const sleepFn = vi.fn(async (ms: number) => {
      sleeps.push(ms);
    });
    let nowMs = 0;
    const nowFn = vi.fn(() => nowMs);
    const fetchFn = vi.fn(async () => jsonResponse({ result: { data: [] } }));
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn,
      nowFn,
      minIntervalMs: 500,
    });

    await client.call('project.search', {});
    nowMs = 100;
    await client.call('project.search', {});
    expect(sleeps).toEqual([400]);
  });

  it('does not throttle when the min interval has already elapsed', async () => {
    const sleeps: number[] = [];
    const sleepFn = vi.fn(async (ms: number) => {
      sleeps.push(ms);
    });
    let nowMs = 0;
    const nowFn = vi.fn(() => nowMs);
    const fetchFn = vi.fn(async () => jsonResponse({ result: { data: [] } }));
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn,
      nowFn,
      minIntervalMs: 500,
    });

    await client.call('project.search', {});
    nowMs = 2000;
    await client.call('project.search', {});
    expect(sleeps).toEqual([]);
  });

  it('gives up after the configured max number of 429 retries', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '0' },
        }),
    );
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async () => {
        return;
      },
      maxRetries: 2,
    });

    await expect(client.call('project.search', {})).rejects.toThrow(/429/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('sleeps cooldownMs before the call that follows every Nth call to a configured method', async () => {
    const sleeps: number[] = [];
    const fetchFn = vi.fn(async () => jsonResponse({ result: { data: [] } }));
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async (ms: number) => {
        sleeps.push(ms);
      },
      minIntervalMs: 0,
      methodCooldowns: [{ method: 'transaction.search', every: 3, cooldownMs: 1_800_000 }],
    });
    for (let index = 0; index < 4; index += 1) {
      await client.call('transaction.search', {});
    }
    // Calls 1-3 make it through without a cooldown. Right before call #4,
    // because prev count hit the threshold of 3, the 30-minute cooldown fires.
    expect(sleeps).toContain(1_800_000);
    // Only one cooldown by call #4 — not two.
    expect(sleeps.filter((ms) => ms === 1_800_000)).toHaveLength(1);
  });

  it('applies method cooldowns independently per method', async () => {
    const sleeps: number[] = [];
    const fetchFn = vi.fn(async () => jsonResponse({ result: { data: [] } }));
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async (ms: number) => {
        sleeps.push(ms);
      },
      minIntervalMs: 0,
      methodCooldowns: [{ method: 'transaction.search', every: 3, cooldownMs: 1_800_000 }],
    });
    for (let index = 0; index < 5; index += 1) {
      await client.call('project.search', {});
    }
    // project.search isn't configured for a cooldown; no 30-minute sleep.
    expect(sleeps.filter((ms) => ms === 1_800_000)).toHaveLength(0);
  });

  it('includes the Retry-After header and response body when giving up on 429', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response('{"error_info":"rate limited by phab"}', {
          status: 429,
          headers: { 'Retry-After': '17' },
        }),
    );
    const client = createConduitClient({
      endpoint: 'https://phab.example/api',
      apiToken: 'cli-abc123',
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: async () => {
        return;
      },
      maxRetries: 0,
    });
    const error = await client
      .call('project.search', {})
      .then((): Error => {
        throw new Error('expected rejection');
      })
      .catch((error_: unknown): Error => error_ as Error);
    expect(error.message).toMatch(/Retry-After=17/);
    expect(error.message).toMatch(/rate limited by phab/);
  });
});
