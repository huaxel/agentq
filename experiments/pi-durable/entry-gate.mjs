// Trusted pilot supervisor/recovery only. One SQLite statement chooses the
// winner; no PID lookup, missing-file inference, or lease extension.
export function decideLaunch(db, {id, token, dir, slot}, decision) {
  if (!['entered', 'withdrawn'].includes(decision)) throw Error('invalid launch decision');
  return db.prepare(`UPDATE pilot_claim SET phase=?
    WHERE id=? AND token=? AND dir=? AND slot=? AND phase='prepared'
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=pilot_claim.id AND t.status='running'
        AND t.claim_token=pilot_claim.token AND t.claimed_by=pilot_claim.worker
        AND julianday(t.lease_expires_at)>julianday('now'))`).run(decision, id, token, dir, slot).changes === 1;
}
