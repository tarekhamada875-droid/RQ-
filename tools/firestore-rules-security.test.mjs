import fs from 'node:fs';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where, orderBy, limit, writeBatch, runTransaction } from 'firebase/firestore';

const firestoreIndexes = JSON.parse(fs.readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8'));
// Added by the Part 3 index audit (2026-11-29): GET /api/vehicles/inside runs
// equality on status + orderBy entryTime desc, which requires this composite.
// Pinned so the live index cannot silently disappear from the file again.
const vehiclesCompositeIndex = firestoreIndexes.indexes.find((index) =>
  index.collectionGroup === 'vehicles' && index.queryScope === 'COLLECTION'
);
assert.deepEqual(vehiclesCompositeIndex?.fields, [
  { fieldPath: 'status', order: 'ASCENDING' },
  { fieldPath: 'entryTime', order: 'DESCENDING' }
], 'firestore.indexes.json must retain the vehicles status/entryTime composite index');
const activityLogCompositeIndex = firestoreIndexes.indexes.find((index) =>
  index.collectionGroup === 'activity_logs' && index.queryScope === 'COLLECTION' && index.fields.length === 2
);
assert.deepEqual(activityLogCompositeIndex?.fields, [
  { fieldPath: 'garageId', order: 'ASCENDING' },
  { fieldPath: 'timestamp', order: 'DESCENDING' }
], 'firestore.indexes.json must retain the activity_logs garageId/timestamp composite index');
// E1 index audit (2026-11-30): the former 3-field activity_logs (garageId,
// actionType, timestamp) composite was removed — actionType is a write-only
// field since #885 (activity logs carry money ops only; no reader filters or
// orders by actionType). Full read-shape inventory: docs/OPERATIONS.md,
// "Index audit (E1)" section. Negative guard so the write-cost orphan cannot
// silently return.
assert.ok(
  !firestoreIndexes.indexes.some((index) =>
    index.collectionGroup === 'activity_logs' &&
    index.fields.some((field) => field.fieldPath === 'actionType')
  ),
  'activity_logs has no actionType reader — do not reintroduce the orphaned actionType composite index (docs/OPERATIONS.md, Index audit E1)'
);
for (const [collectionGroup, equalityField] of [
  ['garages', 'createdByDelegateId'],
  ['garages', 'referrerId']
]) {
  const pageIndex = firestoreIndexes.indexes.find((index) =>
    index.collectionGroup === collectionGroup && index.queryScope === 'COLLECTION' &&
    index.fields.some((field) => field.fieldPath === equalityField) &&
    index.fields.some((field) => field.fieldPath === 'createdAt' && field.order === 'DESCENDING')
  );
  assert.ok(pageIndex, `firestore.indexes.json must include ${collectionGroup}.${equalityField}/createdAt descending for cursor pages`);
}

// Phase 7a (BFF end-state): the rules file must remain a pure deny-all. Any
// allow statement without an `if false` guard is a client grant and a
// regression — browsers reach data only through the Worker (Admin SDK).
const rulesText = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const permissiveAllow = rulesText
  .split('\n')
  .filter((line) => !line.includes('if false'))
  .some((line) => /\ballow\b/.test(line));
assert.equal(
  permissiveAllow,
  false,
  'firestore.rules must contain no grants beyond deny-all (allow ... if false) — client Firestore access is retired; add Worker routes instead'
);

const env = await initializeTestEnvironment({
  projectId: 'demo-rq-unified-hono',
  firestore: {
    databaseId: 'ai-studio-b470b79a-6ebe-4e99-9d28-d7bc08d72759',
    host: process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] || '127.0.0.1',
    port: Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] || 8080),
    rules: fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8')
  }
});

const session = (uid, role, entityId = uid, isActive = true) => ({
  uid,
  role,
  entityId,
  sessionId: `${uid}-session`,
  isActive,
  createdAt: new Date(),
  lastActive: new Date()
});

const garage = (name, extra = {}) => ({
  name,
  phone: '000',
  hourlyRate: 1,
  overnightRate: 1,
  subscriptionExpiry: new Date(),
  createdAt: new Date(),
  billingModel: 'subscription',
  ...extra
});

// Mirrors claimSessionInTransaction's browser fallback writes. The Worker is
// authoritative; tests cover denied changes and the heartbeat-only edge case
// where matching legacy session state can still permit the fallback transaction.
const attemptBrowserSessionClaimFallback = (db, uid, sessionId, garageId = 'g-1') => runTransaction(db, async (transaction) => {
  const entityRef = doc(db, `garages/${garageId}`);
  const securitySessionRef = doc(db, `garage_sessions/${uid}`);
  const [entitySnap, securitySessionSnap] = await Promise.all([
    transaction.get(entityRef),
    transaction.get(securitySessionRef)
  ]);

  const data = entitySnap.exists() ? entitySnap.data() : {};
  const existing = Array.isArray(data.activeSessionIds)
    ? data.activeSessionIds.filter((id) => typeof id === 'string' && id.length > 0)
    : (data.currentSessionId ? [data.currentSessionId] : []);
  const activeSessionIds = [...new Set([...existing, sessionId])].slice(-100);

  if (entitySnap.exists()) {
    transaction.update(entityRef, {
      currentSessionId: sessionId,
      activeSessionIds,
      lastActive: new Date()
    });
  }
  if (securitySessionSnap.exists()) {
    transaction.update(securitySessionRef, {
      isActive: true,
      sessionId,
      lastActive: new Date()
    });
  }
});

try {
  const legacySupervisor = { name: 'Synthetic Preserved Supervisor', role: 'supervisor' };
  const legacySession = {
    uid: 'sup-uid', role: 'supervisor', entityId: 'sup-1',
    sessionId: 'legacy-session', isActive: true
  };

  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'admin_sessions/admin-uid'), session('admin-uid', 'admin'));
    await setDoc(doc(db, 'garage_sessions/owner-uid'), session('owner-uid', 'garage', 'g-1'));
    await setDoc(doc(db, 'garage_sessions/inactive-owner-uid'), session('inactive-owner-uid', 'garage', 'g-1', false));
    await setDoc(doc(db, 'delegate_sessions/delegate-uid'), session('delegate-uid', 'delegate', 'del-1'));
    await setDoc(doc(db, 'supervisor_sessions/sup-uid'), legacySession);
    await setDoc(doc(db, 'supervisors/sup-1'), legacySupervisor);

    await setDoc(doc(db, 'delegates/del-1'), {
      name: 'Synthetic Delegate', phone: '', role: 'delegate', createdAt: new Date(), totalRechargedAmount: 0
    });
    await setDoc(doc(db, 'delegates/del-2'), {
      name: 'Other Delegate', phone: '', role: 'delegate', createdAt: new Date(), totalRechargedAmount: 0
    });
    await setDoc(doc(db, 'garages/g-1'), garage('Synthetic Garage', { createdByDelegateId: 'del-1' }));
    await setDoc(doc(db, 'garages/g-2'), garage('Other Synthetic Garage'));
    await setDoc(doc(db, 'garages/g-fallback-match'), garage('Synthetic Matching Session Garage', {
      currentSessionId: 'fallback-match-uid-session',
      activeSessionIds: ['fallback-match-uid-session']
    }));
    await setDoc(doc(db, 'garage_sessions/fallback-match-uid'), session('fallback-match-uid', 'garage', 'g-fallback-match'));
    await setDoc(doc(db, 'system_config/safe-config'), {
      startupNotice: 'synthetic',
      walletNumber: 'synthetic-wallet',
      monthlySubscribersFlatFee: 250,
      syntheticSensitiveField: 'private-to-authenticated'
    });
    await setDoc(doc(db, 'admin_settings/wallet_number'), { value: 'synthetic-wallet' });
    await setDoc(doc(db, 'admin_settings/subscription_prices'), { value: { monthly: 500 } });
    await setDoc(doc(db, 'admin_settings/private_setting'), { value: 'admin-only' });

    await setDoc(doc(db, 'garages/g-1/subscribers/sub-1'), {
      id: 'sub-1', ownerName: 'Synthetic Owner', phone: '000', plateNumber: 'ABC123',
      plateNumberRaw: 'ABC123', startDate: '2026-10-01', endDate: '2026-10-31',
      garageId: 'g-1', createdAt: new Date()
    });
    await setDoc(doc(db, 'garages/g-1/daily_counts/2026-10-07'), {
      dateId: '2026-10-07', count: 1, limit: 10
    });

    const activityLogBatch = writeBatch(db);
    for (let index = 0; index < 205; index += 1) {
      const logId = `activity-index-${String(index).padStart(3, '0')}`;
      activityLogBatch.set(doc(db, `activity_logs/${logId}`), {
        garageId: 'g-1',
        timestamp: new Date(Date.UTC(2026, 9, 15, 12, 0, 0) - index * 60 * 1000),
        actionType: 'vehicle_exit',
        actorName: 'Synthetic Manager',
        plateNumberRaw: `TEST${index}`
      });
    }
    await activityLogBatch.commit();

  });

  // The rules deny every client read. These contexts exist to prove the
  // denial for each role, including the roles the old rules used to grant.
  const adminDb = env.authenticatedContext('admin-uid').firestore();
  const ownerDb = env.authenticatedContext('owner-uid').firestore();
  const fallbackOwnerDb = env.authenticatedContext('fallback-owner-uid').firestore();
  const fallbackMatchDb = env.authenticatedContext('fallback-match-uid').firestore();
  const inactiveOwnerDb = env.authenticatedContext('inactive-owner-uid').firestore();
  // plainUserDb: an authenticated Firebase uid with NO session anywhere —
  // proves the rules authorize by session records, not by login alone.
  const plainUserDb = env.authenticatedContext('plain-user-uid').firestore();
  const delegateDb = env.authenticatedContext('delegate-uid').firestore();
  const unauthenticatedDb = env.unauthenticatedContext().firestore();

  // The activity-history query (composite index garageId/timestamp desc) is
  // still exercised, but through the Admin SDK path, which bypasses rules
  // yet still requires the index to exist.
  await env.withSecurityRulesDisabled(async (context) => {
    const serverDb = context.firestore();
    const orderedActivityLogs = await getDocs(query(
      collection(serverDb, 'activity_logs'),
      where('garageId', '==', 'g-1'),
      where('timestamp', '>=', new Date('2026-10-15T00:00:00.000Z')),
      orderBy('timestamp', 'desc'),
      limit(200)
    ));
    assert.equal(orderedActivityLogs.size, 200, 'activity history query must retain its documented 200-record cap');
    assert.equal(orderedActivityLogs.docs[0].id, 'activity-index-000', 'activity history must return the newest matching record first');
    assert.equal(orderedActivityLogs.docs[199].id, 'activity-index-199', 'the final record must still be within the newest 200');
    assert.ok(orderedActivityLogs.docs.every((log) => log.data().garageId === 'g-1'), 'activity history must remain garage-scoped');
  });

  // Phase 7a: every previously granted client read is now denied for every
  // role — admin, owner, delegate, session-less user, unauthenticated.
  await assertFails(getDoc(doc(adminDb, 'garages/g-1')));
  await assertFails(getDocs(collection(adminDb, 'garages')));
  await assertFails(getDoc(doc(ownerDb, 'garages/g-1')));
  await assertFails(getDoc(doc(ownerDb, 'garages/g-2')));
  await assertFails(getDoc(doc(plainUserDb, 'garages/g-1')));
  await assertFails(getDoc(doc(plainUserDb, 'garages/g-2')));
  await assertFails(getDoc(doc(delegateDb, 'garages/g-1')));
  await assertFails(getDoc(doc(delegateDb, 'garages/g-2')));
  await assertFails(getDoc(doc(delegateDb, 'delegates/del-1')));
  await assertFails(getDoc(doc(delegateDb, 'delegates/del-2')));
  await assertFails(getDoc(doc(unauthenticatedDb, 'garages/g-1')));

  // Admin settings are unreadable by every client role, including Admin sessions.
  await assertFails(getDoc(doc(adminDb, 'admin_settings/wallet_number')));
  await assertFails(getDoc(doc(adminDb, 'admin_settings/subscription_prices')));
  await assertFails(getDoc(doc(ownerDb, 'admin_settings/wallet_number')));
  await assertFails(getDoc(doc(ownerDb, 'admin_settings/subscription_prices')));
  await assertFails(getDoc(doc(ownerDb, 'admin_settings/private_setting')));

  // A session-less authenticated user has no owner key for protected garage settings.
  const deniedGarageWrites = [
    updateDoc(doc(plainUserDb, 'garages/g-1'), { hourlyRate: 99 }),
    updateDoc(doc(plainUserDb, 'garages/g-1'), { overnightRate: 99 }),
    updateDoc(doc(plainUserDb, 'garages/g-1'), { trialDecision: 'continued' })
  ];
  await Promise.all(deniedGarageWrites.map(assertFails));
  await assertFails(updateDoc(doc(plainUserDb, 'garages/g-1'), { lastActive: new Date() }));
  await assertFails(updateDoc(doc(inactiveOwnerDb, 'garages/g-1'), { hourlyRate: 99 }));

  // The actual garage owner and Admin retain their intended management path.
  // Browser writes to financial fields (credits, legacy creditBalance) are denied.
  await assertFails(updateDoc(doc(adminDb, 'garages/g-1'), {
    credits: 999
  }));
  await assertFails(updateDoc(doc(ownerDb, 'garages/g-1'), {
    credits: 999
  }));
  await assertFails(updateDoc(doc(ownerDb, 'garages/g-1'), {
    creditBalance: { paid: 999, referral: 0, trial: 0 }
  }));
  await assertFails(updateDoc(doc(ownerDb, 'garages/g-1'), { hourlyRate: 2 }));
  await assertFails(updateDoc(doc(ownerDb, 'garages/g-1'), { trialDecision: 'continued' }));
  await assertFails(updateDoc(doc(ownerDb, 'garages/g-2'), { hourlyRate: 2 }));
  await assertFails(updateDoc(doc(adminDb, 'garages/g-2'), { hourlyRate: 3 }));

  // Session records remain server-created and are never readable by clients.
  await assertFails(getDoc(doc(ownerDb, 'garage_sessions/owner-uid')));
  await assertFails(updateDoc(doc(ownerDb, 'garage_sessions/owner-uid'), { lastActive: new Date() }));
  await assertFails(updateDoc(doc(ownerDb, 'garage_sessions/owner-uid'), { isActive: false }));
  await assertFails(setDoc(doc(ownerDb, 'garage_sessions/new-owner'), session('new-owner', 'garage', 'g-1')));
  await assertFails(updateDoc(doc(ownerDb, 'garage_sessions/stranger-uid'), { lastActive: new Date() }));

  // A legacy client transaction cannot replace a different session ID or create
  // a new session record after the Worker validation/claim path fails.
  await assertFails(attemptBrowserSessionClaimFallback(ownerDb, 'owner-uid', 'browser-fallback-session'));
  await assertFails(attemptBrowserSessionClaimFallback(fallbackOwnerDb, 'fallback-owner-uid', 'browser-fallback-new-session'));
  // Even a matching legacy state cannot be refreshed by a browser transaction;
  // the Worker is the only session writer.
  await assertFails(attemptBrowserSessionClaimFallback(
    fallbackMatchDb,
    'fallback-match-uid',
    'fallback-match-uid-session',
    'g-fallback-match'
  ));
  await assertFails(getDoc(doc(ownerDb, 'garage_sessions/owner-uid')));

  // Browser roles must use the Worker projection; nobody reads the raw private config document.
  for (const signedInDb of [adminDb, ownerDb, plainUserDb, delegateDb]) {
    await assertFails(getDoc(doc(signedInDb, 'system_config/safe-config')));
  }
  await assertFails(getDoc(doc(unauthenticatedDb, 'system_config/safe-config')));
  await assertFails(updateDoc(doc(adminDb, 'system_config/safe-config'), { startupNotice: 'admin-update' }));
  await assertFails(updateDoc(doc(plainUserDb, 'system_config/safe-config'), { startupNotice: 'unauthorized-update' }));

  // Subscriber reads are denied for every client role, including owner and
  // admin (owner rule: customer data reaches browsers only via the Worker).
  // Every subscriber mutation is Worker-only.
  const subscriberPath = 'garages/g-1/subscribers/sub-1';
  for (const readerDb of [adminDb, ownerDb]) {
    await assertFails(getDoc(doc(readerDb, subscriberPath)));
    await assertFails(getDocs(collection(readerDb, 'garages/g-1/subscribers')));
  }
  await assertFails(getDoc(doc(delegateDb, subscriberPath)));
  await assertFails(getDocs(collection(delegateDb, 'garages/g-1/subscribers')));


  // Vehicle records: denied for every client role, same as subscribers.
  for (const readerDb of [adminDb, ownerDb]) {
    await assertFails(getDoc(doc(readerDb, 'garages/g-1/vehicles/ABC123')));
    await assertFails(getDocs(collection(readerDb, 'garages/g-1/vehicles')));
  }
  await assertFails(getDoc(doc(delegateDb, 'garages/g-1/vehicles/ABC123')));
  await assertFails(getDocs(collection(delegateDb, 'garages/g-1/vehicles')));
  const deniedSubscriberMutations = [adminDb, ownerDb, plainUserDb, delegateDb].flatMap((clientDb, index) => [
    setDoc(doc(clientDb, `garages/g-1/subscribers/client-created-${index}`), {
      id: `client-created-${index}`, ownerName: 'Client Write', phone: '000', plateNumber: 'ZZZ999',
      plateNumberRaw: 'ZZZ999', startDate: '2026-10-01', endDate: '2026-10-31', garageId: 'g-1', createdAt: new Date()
    }),
    updateDoc(doc(clientDb, subscriberPath), { ownerName: 'Unauthorized Client Update' }),
    deleteDoc(doc(clientDb, subscriberPath))
  ]);
  await Promise.all(deniedSubscriberMutations.map(assertFails));

  // Delegate records are readable by scope, but all browser writes go through the Worker.
  await assertFails(updateDoc(doc(delegateDb, 'delegates/del-1'), { lastActive: new Date() }));
  await assertFails(updateDoc(doc(delegateDb, 'delegates/del-1'), { name: 'Unauthorized Rename' }));
  await assertFails(updateDoc(doc(delegateDb, 'delegates/del-2'), { lastActive: new Date() }));
  await assertFails(updateDoc(doc(delegateDb, 'private_pins/del-1'), { pin: '1234' }));

  // Retired Supervisor history is preserved but never grants access.
  const retiredDb = env.authenticatedContext('sup-uid').firestore();
  const deniedReads = [
    getDoc(doc(retiredDb, 'supervisor_sessions/sup-uid')),
    getDoc(doc(retiredDb, 'supervisors/sup-1')),
    getDocs(collection(retiredDb, 'supervisors')),
    getDoc(doc(retiredDb, 'delegates/del-1')),
    getDoc(doc(retiredDb, 'garages/g-1')),
    getDocs(collection(retiredDb, 'garages')),
    getDoc(doc(retiredDb, 'garages/g-1/subscribers/sub-1')),
    getDoc(doc(retiredDb, 'garages/g-1/daily_counts/2026-10-07'))
  ];
  await Promise.all(deniedReads.map(assertFails));

  const deniedRetiredWrites = [
    updateDoc(doc(retiredDb, 'supervisor_sessions/sup-uid'), { lastActive: new Date() }),
    deleteDoc(doc(retiredDb, 'supervisor_sessions/sup-uid')),
    setDoc(doc(retiredDb, 'supervisor_sessions/new-uid'), legacySession),
    updateDoc(doc(retiredDb, 'supervisors/sup-1'), { name: 'Must Not Change' }),
    deleteDoc(doc(retiredDb, 'supervisors/sup-1')),
    setDoc(doc(retiredDb, 'supervisors/new-id'), legacySupervisor),
    updateDoc(doc(retiredDb, 'delegates/del-1'), { name: 'Should Be Denied' }),
    deleteDoc(doc(retiredDb, 'delegates/del-1')),
    updateDoc(doc(retiredDb, 'garages/g-1/subscribers/sub-1'), { ownerName: 'Should Be Denied', phone: '001' }),
    deleteDoc(doc(retiredDb, 'garages/g-1/subscribers/sub-1')),
    updateDoc(doc(retiredDb, 'garages/g-1/daily_counts/2026-10-07'), { count: 2 }),
    setDoc(doc(retiredDb, 'garages/g-1/daily_counts/2026-10-08'), { dateId: '2026-10-08', count: 1, limit: 10 })
  ];
  await Promise.all(deniedRetiredWrites.map(assertFails));

  // Confirm denied client attempts left the seeded legacy records untouched.
  await env.withSecurityRulesDisabled(async (context) => {
    const storedDb = context.firestore();
    assert.deepEqual((await getDoc(doc(storedDb, 'supervisor_sessions/sup-uid'))).data(), legacySession);
    assert.deepEqual((await getDoc(doc(storedDb, 'supervisors/sup-1'))).data(), legacySupervisor);
  });

  console.log('Firestore rules emulator matrix passed: full client deny-all (all roles, all collections), activity-log composite index and ordering via the Admin SDK path, retired supervisor full-deny, Worker-only mutations everywhere.');
} finally {
  await env.cleanup();
}
