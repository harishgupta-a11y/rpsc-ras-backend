/**
 * RPSC RAS 24/7 Multi-Agent Continuous Examination Worker
 * 
 * Mandate:
 * - 20 questions in each of the 6 question types for FOUNDATION (120 questions).
 * - 20 questions in each of the 6 question types for ADVANCED (120 questions).
 * - Total: 240 distinct question pairs (240 EN + 240 HI = 480 rows) per subtopic.
 * 
 * 6 Supported Question Types:
 * 1. CLASSICAL (Direct Single-Answer)
 * 2. STATEMENT (Multi-Statement with I/II/III or A/B/C)
 * 3. MATCH (Match Column I with Column II)
 * 4. CHRONOLOGY (Historical / Administrative Sequencing)
 * 5. ASSERTION_REASON (Assertion (A) and Reason (R))
 * 6. NOT_MATCHED (Identify Incorrectly Matched Pair)
 * 
 * Process:
 * - Cycles systematically across all 103 topics and 734 subtopics.
 * - Checks existing counts across all 12 (format x difficulty) buckets for each subtopic.
 * - Focuses generation only on buckets with shortfall.
 * - Advances immediately to the next subtopic once all 12 buckets hit 20 questions.
 */

const fs = require('fs');
const path = require('path');
const db = require('./database/db');

const STATUS_FILE = path.join(__dirname, 'public', 'generation_status.json');
const LOG_FILE = path.join(__dirname, 'generation_log.txt');

const QUESTIONS_PER_BUCKET = 20;

const TARGET_FORMAT_BUCKETS = [
    // Foundation Tier (6 Formats x 20 Questions = 120 Foundation)
    { format: 'CLASSICAL', difficulty: 'FOUNDATION', label: 'Classical / Direct (Foundation)', target: QUESTIONS_PER_BUCKET },
    { format: 'STATEMENT', difficulty: 'FOUNDATION', label: 'Multi-Statement (Foundation)', target: QUESTIONS_PER_BUCKET },
    { format: 'MATCH', difficulty: 'FOUNDATION', label: 'Match Columns (Foundation)', target: QUESTIONS_PER_BUCKET },
    { format: 'CHRONOLOGY', difficulty: 'FOUNDATION', label: 'Chronology / Sequence (Foundation)', target: QUESTIONS_PER_BUCKET },
    { format: 'ASSERTION_REASON', difficulty: 'FOUNDATION', label: 'Assertion-Reason (Foundation)', target: QUESTIONS_PER_BUCKET },
    { format: 'NOT_MATCHED', difficulty: 'FOUNDATION', label: 'Not Matched / Negative (Foundation)', target: QUESTIONS_PER_BUCKET },

    // Advanced Tier (6 Formats x 20 Questions = 120 Advanced)
    { format: 'CLASSICAL', difficulty: 'ADVANCED', label: 'Classical / Direct (Advanced)', target: QUESTIONS_PER_BUCKET },
    { format: 'STATEMENT', difficulty: 'ADVANCED', label: 'Multi-Statement (Advanced)', target: QUESTIONS_PER_BUCKET },
    { format: 'MATCH', difficulty: 'ADVANCED', label: 'Match Columns (Advanced)', target: QUESTIONS_PER_BUCKET },
    { format: 'CHRONOLOGY', difficulty: 'ADVANCED', label: 'Chronology / Sequence (Advanced)', target: QUESTIONS_PER_BUCKET },
    { format: 'ASSERTION_REASON', difficulty: 'ADVANCED', label: 'Assertion-Reason (Advanced)', target: QUESTIONS_PER_BUCKET },
    { format: 'NOT_MATCHED', difficulty: 'ADVANCED', label: 'Not Matched / Negative (Advanced)', target: QUESTIONS_PER_BUCKET }
];

let isRunning = false;
let shouldStop = false;
let batchCounter = 0;
let currentStatus = {
    isRunning: false,
    status: 'IDLE',
    current_topic_id: null,
    current_topic_name: null,
    currentTopic: null,
    currentFormat: null,
    currentDifficulty: null,
    currentBucket: null,
    bucketProgress: null,
    foundationCompleted: 0,
    advancedCompleted: 0,
    subtopicTotalPairs: 0,
    targetPerSubtopic: 240, // 120 Foundation + 120 Advanced
    batchNumber: 0,
    language: 'Bilingual (EN + HI)',
    subject_name: null,
    total_generated_this_session: 0,
    database_total_questions: 0,
    last_updated: new Date().toISOString(),
    last_message: 'Examination Board Worker ready'
};

function sleep(ms) {
    const start = Date.now();
    return new Promise(resolve => {
        const interval = setInterval(() => {
            if (shouldStop || Date.now() - start >= ms) {
                clearInterval(interval);
                resolve();
            }
        }, 200);
    });
}

function updateLiveStatus(statusObj) {
    currentStatus = { ...currentStatus, ...statusObj, last_updated: new Date().toISOString() };
    try {
        fs.writeFileSync(STATUS_FILE, JSON.stringify(currentStatus, null, 2), 'utf8');
    } catch (e) {}
}

function appendLog(message) {
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] ${message}\n`;
    console.log(line.trim());
    try {
        fs.appendFileSync(LOG_FILE, line, 'utf8');
    } catch (e) {}
}

async function runWorkerLoop() {
    // Disabled: automatic topic/subtopic question generation is turned off.
    isRunning = false;
    return;
    if (isRunning) {
        appendLog('[Cloud Worker] Already running. Skipping duplicate start.');
        return;
    }

    isRunning = true;
    shouldStop = false;
    appendLog('=== [Cloud Worker] Started 24/7 Multi-Agent Examination Pipeline ===');
    appendLog(`Target: 20 questions per format (120 Foundation + 120 Advanced = 240 question pairs per subtopic) across all 103 topics.`);
    updateLiveStatus({ 
        isRunning: true, 
        status: 'RUNNING', 
        last_message: 'Worker started: 120 Foundation + 120 Advanced questions per subtopic across all 103 topics' 
    });

    let sessionGenerated = 0;

    while (!shouldStop) {
        try {
            // Load all subtopics ordered by topic and subtopic sequence
            const subtopics = await db.all(`
                SELECT 
                    s.subject_id, s.subject_name, 
                    t.topic_id, t.topic_name, 
                    m.minute_topic_id, m.minute_topic_name
                FROM minute_topics m
                JOIN topics t ON m.topic_id = t.topic_id
                JOIN units u ON t.unit_id = u.unit_id
                JOIN subjects s ON u.subject_id = s.subject_id
                WHERE m.language = 'EN'
                ORDER BY t.topic_id ASC, m.minute_topic_id ASC
            `);

            if (!subtopics || subtopics.length === 0) {
                appendLog('[Cloud Worker] No subtopics found in database. Sleeping 30s...');
                await sleep(30000);
                continue;
            }

            let anySubtopicNeededWork = false;

            for (let sIdx = 0; sIdx < subtopics.length; sIdx++) {
                if (shouldStop) break;

                const sub = subtopics[sIdx];

                // Query existing counts across all buckets for this subtopic
                const existingRows = await db.all(`
                    SELECT question_format, difficulty, count(*) as cnt 
                    FROM questions 
                    WHERE minute_topic_id = ? AND language = 'EN'
                    GROUP BY question_format, difficulty
                `, [sub.minute_topic_id]);

                const bucketCounts = {};
                let totalSubtopicEn = 0;
                let foundTotal = 0;
                let advTotal = 0;

                for (const r of existingRows) {
                    const fmt = r.question_format ? r.question_format.toUpperCase() : 'CLASSICAL';
                    const diff = r.difficulty ? r.difficulty.toUpperCase() : 'ADVANCED';
                    const key = `${fmt}_${diff}`;
                    bucketCounts[key] = (bucketCounts[key] || 0) + r.cnt;
                    totalSubtopicEn += r.cnt;
                    if (diff === 'FOUNDATION') foundTotal += r.cnt;
                    else advTotal += r.cnt;
                }

                // Identify pending buckets that have fewer than 20 questions
                const pendingBuckets = TARGET_FORMAT_BUCKETS.filter(b => {
                    const current = bucketCounts[`${b.format}_${b.difficulty}`] || 0;
                    return current < b.target;
                });

                if (pendingBuckets.length === 0) {
                    // All 12 buckets satisfied (120 Foundation + 120 Advanced = 240 questions)
                    continue;
                }

                anySubtopicNeededWork = true;
                const totalNeeded = 240 - totalSubtopicEn;
                appendLog(`\n>>> [Cloud Worker] Target Subtopic (${sIdx + 1}/${subtopics.length}): Topic ${sub.topic_id} -> Subtopic ${sub.minute_topic_id} "${sub.minute_topic_name}" [${sub.subject_name}]`);
                appendLog(`    Status: ${foundTotal}/120 Foundation, ${advTotal}/120 Advanced (Total: ${totalSubtopicEn}/240 pairs, Shortfall: ${totalNeeded})`);
                appendLog(`    Pending Buckets: ${pendingBuckets.length} of 12`);

                for (const bucket of pendingBuckets) {
                    if (shouldStop) break;

                    const bucketKey = `${bucket.format}_${bucket.difficulty}`;
                    let currentInBucket = bucketCounts[bucketKey] || 0;

                    while (currentInBucket < bucket.target && !shouldStop) {
                        batchCounter++;
                        const neededInBucket = bucket.target - currentInBucket;
                        const batchCount = Math.min(neededInBucket, 5); // 5 questions per batch for high board rigor

                        appendLog(`[Cloud Worker] Formulating ${batchCount} questions for [${bucket.label}] (${currentInBucket}/${bucket.target} done)...`);

                        updateLiveStatus({
                            isRunning: true,
                            status: 'RUNNING',
                            current_topic_id: sub.topic_id,
                            current_topic_name: sub.topic_name,
                            currentTopic: `Topic ${sub.topic_id}: ${sub.minute_topic_name}`,
                            currentFormat: bucket.format,
                            currentDifficulty: bucket.difficulty,
                            currentBucket: bucket.label,
                            bucketProgress: `${currentInBucket}/${bucket.target}`,
                            foundationCompleted: foundTotal,
                            advancedCompleted: advTotal,
                            subtopicTotalPairs: totalSubtopicEn,
                            batchNumber: batchCounter,
                            subject_name: sub.subject_name,
                            language: 'Bilingual (EN + HI)',
                            last_message: `Examination Board evaluating ${batchCount} questions for ${bucket.label}...`
                        });

                        let attempts = 0;
                        let success = false;

                        while (attempts < 3 && !success && !shouldStop) {
                            attempts++;
                            try {
                                const inserted = await generateAndPersistQuestions(db, {
                                    topicId: sub.topic_id,
                                    minuteTopicId: sub.minute_topic_id,
                                    language: 'EN',
                                    difficulty: bucket.difficulty,
                                    questionFormat: bucket.format,
                                    count: batchCount
                                });

                                if (inserted && inserted.length > 0) {
                                    sessionGenerated += inserted.length;
                                    currentInBucket += inserted.length;
                                    bucketCounts[bucketKey] = currentInBucket;
                                    totalSubtopicEn += inserted.length;
                                    if (bucket.difficulty === 'FOUNDATION') foundTotal += inserted.length;
                                    else advTotal += inserted.length;
                                    success = true;

                                    const dbTotalRes = await db.all('SELECT count(*) as total FROM questions');
                                    const dbTotal = dbTotalRes?.[0]?.total || 0;

                                    const msg = `SUCCESS: Topic ${sub.topic_id} | Subtopic ${sub.minute_topic_id} | Added: ${inserted.length} pairs for [${bucket.label}] | Bucket: ${currentInBucket}/${bucket.target} | Subtopic Total: ${totalSubtopicEn}/240 (F:${foundTotal}, A:${advTotal}) | Total in DB: ${dbTotal}`;
                                    appendLog(msg);

                                    updateLiveStatus({
                                        isRunning: true,
                                        status: 'RUNNING',
                                        current_topic_id: sub.topic_id,
                                        current_topic_name: sub.topic_name,
                                        currentTopic: `Topic ${sub.topic_id}: ${sub.minute_topic_name}`,
                                        currentFormat: bucket.format,
                                        currentDifficulty: bucket.difficulty,
                                        currentBucket: bucket.label,
                                        bucketProgress: `${currentInBucket}/${bucket.target}`,
                                        foundationCompleted: foundTotal,
                                        advancedCompleted: advTotal,
                                        subtopicTotalPairs: totalSubtopicEn,
                                        batchNumber: batchCounter,
                                        language: 'Bilingual (EN + HI)',
                                        subject_name: sub.subject_name,
                                        total_generated_this_session: sessionGenerated,
                                        database_total_questions: dbTotal,
                                        last_message: msg
                                    });
                                } else {
                                    appendLog(`[Cloud Worker] 0 candidates approved by Board for ${bucket.label}. Retrying with fresh research grounding...`);
                                    break;
                                }
                            } catch (err) {
                                appendLog(`[Cloud Worker] ERROR on Subtopic ${sub.minute_topic_id} [${bucket.label}, attempt ${attempts}]: ${err.message}`);
                                if (err.message && (err.message.includes('429') || err.message.includes('quota'))) {
                                    appendLog('[Cloud Worker] Rate limit reached. Cooling down 25 seconds...');
                                    updateLiveStatus({ last_message: 'Rate limit reached. Cooling down 25s...' });
                                    await sleep(25000);
                                } else {
                                    await sleep(6000);
                                }
                            }
                        }

                        // Short pause between batches to protect quota
                        await sleep(6000);
                    }
                }

                appendLog(`[Cloud Worker] Subtopic "${sub.minute_topic_name}" processing pass completed (${totalSubtopicEn}/240 pairs). Advancing to next subtopic...`);
            }

            if (!anySubtopicNeededWork) {
                appendLog(`[Cloud Worker] All ${subtopics.length} syllabus subtopics have fully reached 120 Foundation + 120 Advanced question pairs (240 pairs per subtopic)! Full syllabus fully populated. Sleeping 1 hour...`);
                updateLiveStatus({
                    status: 'COMPLETED_SYLLABUS',
                    last_message: `All ${subtopics.length} subtopics populated with 120 Foundation + 120 Advanced questions.`
                });
                await sleep(3600000);
            } else if (!shouldStop) {
                appendLog(`[Cloud Worker] Syllabus pass completed. Pausing 60s before next verification cycle...`);
                await sleep(60000);
            }

        } catch (loopErr) {
            appendLog(`[Cloud Worker] Unexpected loop error: ${loopErr.message}. Cooling down 30s...`);
            await sleep(30000);
        }
    }

    isRunning = false;
    appendLog('=== [Cloud Worker] Stopped gracefully ===');
    updateLiveStatus({ isRunning: false, status: 'STOPPED', last_message: 'Worker stopped' });
}

function startWorker() {
    // Disabled per product requirement: stop all automatic question generation for topics and subtopics.
    // Curated questions are added manually; automatic generation remains active only for YouTube Smart Practice and Flashcards.
    isRunning = false;
    updateLiveStatus({
        isRunning: false,
        status: 'DISABLED',
        last_message: 'Automatic topic/subtopic question generation is disabled.'
    });
    return {
        started: false,
        disabled: true,
        message: 'Automatic topic/subtopic question generation is disabled. Curated questions are managed manually.'
    };
}

function stopWorker() {
    if (isRunning) {
        shouldStop = true;
        updateLiveStatus({
            last_message: 'Stopping worker gracefully after current batch...'
        });
        return { stopping: true, message: 'Worker stop signal sent. It will stop after current batch.' };
    }
    return { stopping: false, message: 'Worker is not running' };
}

function getWorkerStatus() {
    return {
        ...currentStatus,
        isRunning
    };
}

if (require.main === module) {
    startWorker();
}

module.exports = {
    startWorker,
    stopWorker,
    getWorkerStatus
};
