const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();
setGlobalOptions({ region: "asia-south1", maxInstances: 10 });
const db = admin.firestore();
const F = admin.firestore.FieldValue;
const now = () => F.serverTimestamp();
const requireUser = (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in first.");
  return request.auth.uid;
};
const requireAdmin = (request) => {
  const uid = requireUser(request);
  if (request.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admin access required.");
  return uid;
};
const cleanText = (value, max) => String(value || "").replace(/[<>]/g, "").trim().slice(0, max);
const bdPhone = (value) => /^01[3-9]\d{8}$/.test(String(value || ""));
const money = (n) => Math.round(Number(n) * 100) / 100;
// App Check is required on every callable endpoint. Enable/configure it before production.
const secureCall = (handler) => onCall({ enforceAppCheck: true }, handler);

exports.bootstrapAccount = secureCall(async (request) => {
  const uid = requireUser(request);
  const name = cleanText(request.data.name, 60);
  const phone = String(request.data.phone || "").trim();
  const referralCode = cleanText(request.data.referralCode, 20).toUpperCase();
  if (name.length < 2 || !bdPhone(phone)) throw new HttpsError("invalid-argument", "Enter a valid name and Bangladesh phone number.");

  const userRef = db.doc(`users/${uid}`);
  const existing = await userRef.get();
  if (existing.exists) return { created: false };
  let code = "";
  for (let i = 0; i < 5; i += 1) {
    const candidate = `NS${admin.firestore.Timestamp.now().seconds.toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    if (!(await db.collection("users").where("referralCode", "==", candidate).limit(1).get()).empty) continue;
    code = candidate; break;
  }
  if (!code) throw new HttpsError("aborted", "Could not generate a unique referral code. Try again.");
  let referrer = null;
  if (referralCode) {
    const matches = await db.collection("users").where("referralCode", "==", referralCode).limit(1).get();
    if (!matches.empty && matches.docs[0].id !== uid) referrer = matches.docs[0].id;
  }
  const email = request.auth.token.email || "";
  const batch = db.batch();
  batch.create(userRef, { uid, name, phone, email, referralCode: code, referredBy: referrer, balance: 0, coins: 0, totalEarned: 0, totalWithdrawn: 0, savedWallet: "", createdAt: now(), updatedAt: now() });
  batch.create(db.doc(`publicProfiles/${uid}`), { displayName: name.slice(0, 30), totalEarned: 0, level: "Bronze", createdAt: now() });
  if (referrer) batch.update(db.doc(`users/${referrer}`), { referralCount: F.increment(1), updatedAt: now() });
  await batch.commit();
  return { created: true, referralCode: code };
});

exports.saveWallet = secureCall(async (request) => {
  const uid = requireUser(request); const wallet = String(request.data.wallet || "").trim();
  if (!bdPhone(wallet)) throw new HttpsError("invalid-argument", "Invalid bKash number.");
  await db.doc(`users/${uid}`).update({ savedWallet: wallet, updatedAt: now() });
  return { ok: true };
});

exports.convertCoins = secureCall(async (request) => {
  const uid = requireUser(request); const coins = Math.floor(Number(request.data.coins));
  if (!Number.isInteger(coins) || coins < 1000 || coins % 1000 !== 0) throw new HttpsError("invalid-argument", "Convert in multiples of 1000 coins.");
  const taka = coins / 100;
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`users/${uid}`); const user = (await tx.get(ref)).data();
    if (!user || user.coins < coins) throw new HttpsError("failed-precondition", "Insufficient coins.");
    tx.update(ref, { coins: F.increment(-coins), balance: F.increment(taka), totalEarned: F.increment(taka), updatedAt: now() });
    tx.update(db.doc(`publicProfiles/${uid}`), { totalEarned: F.increment(taka), updatedAt: now() });
    tx.create(db.collection("auditLogs").doc(), { type: "coin_conversion", userId: uid, coins, taka, createdAt: now() });
  });
  return { ok: true, taka };
});

exports.submitTask = secureCall(async (request) => {
  const uid = requireUser(request); const taskId = cleanText(request.data.taskId, 120); const proof = cleanText(request.data.proof, 1000);
  const imageUrl = String(request.data.imageUrl || "").trim();
  if (!taskId || proof.length < 3) throw new HttpsError("invalid-argument", "Task and proof are required.");
  if (imageUrl && !/^https:\/\/[\w.-]+\/.+/i.test(imageUrl)) throw new HttpsError("invalid-argument", "Use a valid HTTPS screenshot URL.");
  const task = await db.doc(`tasks/${taskId}`).get();
  if (!task.exists || task.data().active !== true) throw new HttpsError("not-found", "This task is unavailable.");
  const duplicate = await db.collection("taskSubmissions").where("userId", "==", uid).where("taskId", "==", taskId).where("status", "in", ["pending", "approved"]).limit(1).get();
  if (!duplicate.empty) throw new HttpsError("already-exists", "You already submitted this task.");
  await db.collection("taskSubmissions").add({ userId: uid, taskId, taskTitle: cleanText(task.data().title, 120), rewardCoins: Number(task.data().rewardCoins) || 0, proof, imageUrl, status: "pending", createdAt: now() });
  return { ok: true };
});

exports.reviewTask = secureCall(async (request) => {
  const adminUid = requireAdmin(request); const submissionId = cleanText(request.data.submissionId, 120); const approve = request.data.approve === true;
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`taskSubmissions/${submissionId}`); const submission = (await tx.get(ref)).data();
    if (!submission) throw new HttpsError("not-found", "Submission not found.");
    if (submission.status !== "pending") throw new HttpsError("failed-precondition", "This submission was already reviewed.");
    tx.update(ref, { status: approve ? "approved" : "rejected", reviewedBy: adminUid, reviewedAt: now() });
    if (approve) tx.update(db.doc(`users/${submission.userId}`), { coins: F.increment(submission.rewardCoins), updatedAt: now() });
  });
  return { ok: true };
});

exports.createTask = secureCall(async (request) => {
  requireAdmin(request);
  const title = cleanText(request.data.title, 120);
  const description = cleanText(request.data.description, 1200);
  const rewardCoins = Math.floor(Number(request.data.rewardCoins));
  if (title.length < 3 || description.length < 5 || !Number.isInteger(rewardCoins) || rewardCoins < 1 || rewardCoins > 100000) {
    throw new HttpsError("invalid-argument", "Enter a valid title, description and coin reward.");
  }
  await db.collection("tasks").add({ title, description, rewardCoins, active: true, createdAt: now(), updatedAt: now() });
  return { ok: true };
});

exports.getAdminQueue = secureCall(async (request) => {
  requireAdmin(request);
  const [submissions, withdrawals] = await Promise.all([
    db.collection("taskSubmissions").where("status", "==", "pending").limit(50).get(),
    db.collection("withdrawals").where("status", "==", "pending").limit(50).get()
  ]);
  return {
    submissions: submissions.docs.map((d) => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt?.toDate?.().toISOString() || null })),
    withdrawals: withdrawals.docs.map((d) => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt?.toDate?.().toISOString() || null }))
  };
});

exports.requestWithdrawal = secureCall(async (request) => {
  const uid = requireUser(request); const amount = money(request.data.amount);
  if (!Number.isFinite(amount) || amount < 10) throw new HttpsError("invalid-argument", "Minimum withdrawal is ৳10.");
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`users/${uid}`); const user = (await tx.get(ref)).data();
    if (!user || !bdPhone(user.savedWallet)) throw new HttpsError("failed-precondition", "Save a valid bKash number first.");
    if (user.balance < amount) throw new HttpsError("failed-precondition", "Insufficient balance.");
    const pending = await tx.get(db.collection("withdrawals").where("userId", "==", uid).where("status", "in", ["pending", "approved"]).limit(1));
    if (!pending.empty) throw new HttpsError("already-exists", "You already have a pending withdrawal.");
    tx.update(ref, { balance: F.increment(-amount), pendingWithdrawal: F.increment(amount), updatedAt: now() });
    tx.create(db.collection("withdrawals").doc(), { userId: uid, amount, wallet: user.savedWallet, status: "pending", createdAt: now() });
  });
  return { ok: true };
});

exports.recordPayout = secureCall(async (request) => {
  const adminUid = requireAdmin(request); const withdrawalId = cleanText(request.data.withdrawalId, 120); const transactionId = cleanText(request.data.transactionId, 120);
  if (transactionId.length < 5) throw new HttpsError("invalid-argument", "Provider transaction ID is required.");
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`withdrawals/${withdrawalId}`); const withdrawal = (await tx.get(ref)).data();
    if (!withdrawal || withdrawal.status !== "pending") throw new HttpsError("failed-precondition", "Withdrawal cannot be paid.");
    tx.update(ref, { status: "paid", providerTransactionId: transactionId, paidBy: adminUid, paidAt: now() });
    tx.update(db.doc(`users/${withdrawal.userId}`), { pendingWithdrawal: F.increment(-withdrawal.amount), totalWithdrawn: F.increment(withdrawal.amount), updatedAt: now() });
  });
  return { ok: true };
});

exports.rejectWithdrawal = secureCall(async (request) => {
  const adminUid = requireAdmin(request); const withdrawalId = cleanText(request.data.withdrawalId, 120); const reason = cleanText(request.data.reason, 300);
  if (reason.length < 3) throw new HttpsError("invalid-argument", "A rejection reason is required.");
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`withdrawals/${withdrawalId}`); const withdrawal = (await tx.get(ref)).data();
    if (!withdrawal || withdrawal.status !== "pending") throw new HttpsError("failed-precondition", "Withdrawal cannot be rejected.");
    tx.update(ref, { status: "rejected", rejectionReason: reason, rejectedBy: adminUid, rejectedAt: now() });
    tx.update(db.doc(`users/${withdrawal.userId}`), { balance: F.increment(withdrawal.amount), pendingWithdrawal: F.increment(-withdrawal.amount), updatedAt: now() });
  });
  return { ok: true };
});

exports.createSupportTicket = secureCall(async (request) => {
  const uid = requireUser(request); const subject = cleanText(request.data.subject, 100); const message = cleanText(request.data.message, 2000);
  if (!subject || message.length < 5) throw new HttpsError("invalid-argument", "Provide a subject and message.");
  await db.collection("supportTickets").add({ userId: uid, subject, message, status: "open", createdAt: now() });
  return { ok: true };
});

exports.notifyOnTaskApproved = onDocumentCreated("taskSubmissions/{submissionId}", async (event) => {
  logger.info("New task submission", event.params.submissionId);
});
