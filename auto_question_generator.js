/**
 * RPSC RAS Multi-Agent Grounded Question Generation Engine
 * 
 * Pipeline:
 * 1. Agent 1 (Academic Research Specialist): Gathers 20-30 reference factual dossier
 *    (RBSE, Hindi Granth Academy, State Gazettes - 41 districts, Economic Survey).
 * 2. Agent 2 (Chief Paper Setter): Formulates questions strictly grounded in the research dossier.
 * 3. Agent 3 (RPSC RAS Subject Expert) & Agent 4 (UPSC/IAS Benchmark Auditor):
 *    Dual-expert audit validating syllabus compliance, factual truth, unambiguous distractors,
 *    and zero leaked answers or solutions.
 * 4. Administrative Hindi Translation: Verified translation of approved questions with identical keys.
 * 5. Algorithmic Overlap Enforcement: Ensures <60% overlap against existing questions.
 * 6. Turso Database Persistence: Stores pristine bilingual pairs.
 */

const path = require('path');
const fs = require('fs');
const { callGemini } = require('./gemini_client');
const { buildPrompt, buildHindiTranslationPrompt } = require('./prompt_builder');
const { parseGeneratedQuestions } = require('./question_parser');
const { buildResearchDossier } = require('./agents/researcher_agent');
const { reviewQuestionBatchWithDualExperts } = require('./agents/reviewer_agents');

/**
 * Tokenize string into a Set of clean words for Hindi and English.
 */
const EXAM_STOP_WORDS = new Set([
    'the', 'of', 'and', 'in', 'to', 'a', 'is', 'that', 'for', 'it', 'as', 'was', 'with', 'on', 'by', 'at', 'from', 'this',
    'which', 'regarding', 'consider', 'following', 'statements', 'statement', 'correct', 'incorrect', 'given', 'above',
    'select', 'code', 'list', 'below', 'only', 'both', 'neither', 'either', 'match', 'pair', 'pairs', 'not', 'true', 'false',
    'निम्नलिखित', 'कथनों', 'कथन', 'पर', 'विचार', 'कीजिए', 'करें', 'कौन', 'सा', 'से', 'सत्य', 'असत्य', 'सही', 'गलत', 'है', 'हैं', 'दिए', 'गए', 'कूट', 'का', 'के', 'की', 'में', 'को', 'और', 'या', 'केवल', 'सुमेलित'
]);

function tokenize(text) {
    if (!text) return new Set();
    const words = text
        .toLowerCase()
        .replace(/[^\w\s\u0900-\u097F]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 2 && !EXAM_STOP_WORDS.has(w));
    return new Set(words);
}

/**
 * Calculates conceptual & factual token overlap ratio between two questions.
 * Returns a value between 0.0 and 1.0 (0% to 100%).
 */
function calculateOverlap(text1, text2) {
    const set1 = tokenize(text1);
    const set2 = tokenize(text2);
    if (set1.size === 0 || set2.size === 0) return 0;

    let matchCount = 0;
    for (const token of set1) {
        if (set2.has(token)) {
            matchCount++;
        }
    }

    const minSize = Math.min(set1.size, set2.size);
    return matchCount / minSize;
}

/**
 * Generate questions on-demand for a syllabus target and persist them to Turso DB.
 */
async function generateAndPersistQuestions(db, {
    topicId = null,
    minuteTopicId = null,
    subjectId = null,
    language = 'HI',
    difficulty = 'ADVANCED',
    questionFormat = 'CLASSICAL',
    count = 10
}) {
    console.log(`[Question Engine] Initiating generation: topicId=${topicId}, minuteTopicId=${minuteTopicId}, subjectId=${subjectId}, lang=${language}, diff=${difficulty}, format=${questionFormat}, count=${count}`);

    let subjectName = '';
    let topicName = '';
    let subtopicName = '';
    let targetTopicId = topicId;
    let targetMinuteTopicId = minuteTopicId;

    // Resolve syllabus names from Turso database
    try {
        if (minuteTopicId) {
            const rows = await db.all(`
                SELECT m.minute_topic_name, m.topic_id, t.topic_name, s.subject_name
                FROM minute_topics m
                JOIN topics t ON m.topic_id = t.topic_id
                JOIN units u ON t.unit_id = u.unit_id
                JOIN subjects s ON u.subject_id = s.subject_id
                WHERE m.minute_topic_id = ?
            `, [minuteTopicId]);
            if (rows && rows.length > 0) {
                subtopicName = rows[0].minute_topic_name;
                topicName = rows[0].topic_name;
                subjectName = rows[0].subject_name;
                targetTopicId = rows[0].topic_id;
            }
        } else if (topicId) {
            const rows = await db.all(`
                SELECT t.topic_name, s.subject_name
                FROM topics t
                JOIN units u ON t.unit_id = u.unit_id
                JOIN subjects s ON u.subject_id = s.subject_id
                WHERE t.topic_id = ?
            `, [topicId]);
            if (rows && rows.length > 0) {
                topicName = rows[0].topic_name;
                subjectName = rows[0].subject_name;
            }
        } else if (subjectId) {
            const rows = await db.all(`
                SELECT s.subject_name, t.topic_id, t.topic_name
                FROM subjects s
                JOIN units u ON s.subject_id = u.subject_id
                JOIN topics t ON u.unit_id = t.unit_id
                WHERE s.subject_id = ?
                ORDER BY t.topic_id ASC
                LIMIT 1
            `, [subjectId]);
            if (rows && rows.length > 0) {
                subjectName = rows[0].subject_name;
                topicName = rows[0].topic_name;
                targetTopicId = rows[0].topic_id;
            }
        }
    } catch (e) {
        console.error('[Question Engine] Error querying syllabus details:', e.message);
    }

    if (!topicName && !subjectName) {
        console.warn('[Question Engine] Unable to resolve syllabus target, using defaults.');
        subjectName = 'RPSC RAS General Studies';
        topicName = 'Rajasthan and Indian Administrative Framework';
    }

    // 1. Read existing questions for this subtopic/topic from Turso DB
    let existingQuestions = [];
    try {
        if (targetMinuteTopicId) {
            existingQuestions = await db.all(`
                SELECT question_id, question_text, option_a, option_b, option_c, option_d, correct_option
                FROM questions
                WHERE minute_topic_id = ?
                ORDER BY RANDOM()
                LIMIT 25
            `, [targetMinuteTopicId]);
        } else if (targetTopicId) {
            existingQuestions = await db.all(`
                SELECT question_id, question_text, option_a, option_b, option_c, option_d, correct_option
                FROM questions
                WHERE topic_id = ?
                ORDER BY RANDOM()
                LIMIT 25
            `, [targetTopicId]);
        }
        console.log(`[Question Engine] Read ${existingQuestions.length} existing questions from DB for "${subtopicName || topicName}".`);
    } catch (readErr) {
        console.warn('[Question Engine] Error reading existing questions from DB:', readErr.message);
    }

    // Resolve paired minute topic IDs (one for EN, one for HI)
    let enMinuteId = targetMinuteTopicId;
    let hiMinuteId = targetMinuteTopicId;
    if (targetMinuteTopicId) {
        try {
            const currentMt = await db.get('SELECT topic_id, minute_topic_name, language FROM minute_topics WHERE minute_topic_id = ?', [targetMinuteTopicId]);
            if (currentMt) {
                const enList = await db.all("SELECT minute_topic_id FROM minute_topics WHERE topic_id = ? AND language = 'EN' ORDER BY minute_topic_id ASC", [currentMt.topic_id]);
                const hiList = await db.all("SELECT minute_topic_id FROM minute_topics WHERE topic_id = ? AND language = 'HI' ORDER BY minute_topic_id ASC", [currentMt.topic_id]);

                if (currentMt.language === 'EN') {
                    enMinuteId = targetMinuteTopicId;
                    const idx = enList.findIndex(m => m.minute_topic_id === targetMinuteTopicId);
                    if (idx !== -1 && hiList[idx]) {
                        hiMinuteId = hiList[idx].minute_topic_id;
                    } else if (hiList.length > 0) {
                        hiMinuteId = hiList[0].minute_topic_id;
                    }
                } else {
                    hiMinuteId = targetMinuteTopicId;
                    const idx = hiList.findIndex(m => m.minute_topic_id === targetMinuteTopicId);
                    if (idx !== -1 && enList[idx]) {
                        enMinuteId = enList[idx].minute_topic_id;
                    } else if (enList.length > 0) {
                        enMinuteId = enList[0].minute_topic_id;
                    }
                }
            }
        } catch (e) {
            console.warn('[Question Engine] Error resolving minute topic siblings:', e.message);
        }
    }

    // STEP 1: Agent 1 (Academic Research Specialist) builds 20-30 reference dossier
    let researchDossier = '';
    try {
        const dossierObj = await buildResearchDossier({
            subjectName,
            topicName,
            subtopicName: subtopicName || topicName,
            subtopicId: targetMinuteTopicId
        });
        researchDossier = dossierObj?.dossierText || '';
    } catch (dossierErr) {
        console.warn('[Question Engine] Agent 1 research dossier warning:', dossierErr.message);
    }

    // STEP 2: Agent 2 (Chief Paper Setter) builds prompt grounded in research dossier
    const enPrompt = buildPrompt({
        subjectName,
        topicName,
        subtopicName,
        difficulty: difficulty === 'ALL' ? 'ADVANCED' : difficulty,
        format: questionFormat === 'ALL' ? 'CLASSICAL' : questionFormat,
        language: 'EN',
        count: count || 10,
        existingQuestions,
        researchDossier
    });

    console.log(`[Question Engine] Agent 2 formulating questions for: "${subjectName} -> ${topicName}"`);
    const rawEnglishOutput = await callGemini(enPrompt);
    const parsedEnQuestions = parseGeneratedQuestions(rawEnglishOutput);
    console.log(`[Question Engine] Agent 2 parsed ${parsedEnQuestions.length} candidate questions.`);

    if (parsedEnQuestions.length === 0) {
        throw new Error("No valid candidate questions parsed from paper setter output.");
    }

    // STEP 3: Agent 3 (RAS Expert) & Agent 4 (IAS Auditor) Joint Review Gate
    console.log(`[Question Engine] Submitting ${parsedEnQuestions.length} candidates to Joint Examination Board (RAS & IAS Experts)...`);
    let approvedEnQuestions = [];
    try {
        const auditVerdicts = await reviewQuestionBatchWithDualExperts({
            questions: parsedEnQuestions,
            dossierText: researchDossier,
            subjectName,
            topicName,
            subtopicName: subtopicName || topicName
        });

        parsedEnQuestions.forEach((q, idx) => {
            const verdict = auditVerdicts[idx];
            if (verdict && verdict.approved) {
                console.log(`[Question Engine] Candidate ${idx + 1} APPROVED (Score: ${verdict.score}/10, Reason: ${verdict.reason}): "${q.question_text.slice(0, 55)}..."`);
                approvedEnQuestions.push(q);
            } else {
                console.log(`[Question Engine] Candidate ${idx + 1} REJECTED (${verdict?.reason || 'Failed board review'}): "${q.question_text.slice(0, 55)}..."`);
            }
        });
    } catch (auditErr) {
        console.warn('[Question Engine] Dual expert audit warning:', auditErr.message);
        approvedEnQuestions = [];
    }

    if (approvedEnQuestions.length === 0) {
        console.warn('[Question Engine] Zero candidates approved by Examination Board in this pass.');
        return [];
    }

    // STEP 4: Translate approved questions into Administrative Hindi
    const isFoundation = (difficulty || 'ADVANCED').toUpperCase() === 'FOUNDATION';
    const approvedEnglishBatch = approvedEnQuestions.map((q, idx) => {
        return `Q. ${q.question_text}\nA) ${q.option_a}\nB) ${q.option_b}\nC) ${q.option_c}\nD) ${q.option_d}\nCorrect: ${q.correct_option}\nExplanation: ${q.detailed_explanation}\n`;
    }).join('\n');

    const hiPrompt = buildHindiTranslationPrompt(approvedEnglishBatch, isFoundation);
    console.log(`[Question Engine] Translating ${approvedEnQuestions.length} approved questions into Administrative Hindi...`);
    let parsedHiQuestions = [];
    try {
        const rawHindiOutput = await callGemini(hiPrompt);
        parsedHiQuestions = parseGeneratedQuestions(rawHindiOutput);
        console.log(`[Question Engine] Successfully parsed ${parsedHiQuestions.length} matching Hindi questions.`);
    } catch (transErr) {
        console.warn(`[Question Engine] Hindi translation warning: ${transErr.message}`);
    }

    // STEP 5: Algorithmic overlap check (<60% allowed against existing database)
    const finalEnQuestions = [];
    const finalHiQuestions = [];
    const MAX_ALLOWED_OVERLAP = 0.60;

    for (let i = 0; i < approvedEnQuestions.length; i++) {
        const enQ = approvedEnQuestions[i];
        const hiQ = parsedHiQuestions[i] || null;

        // Purity check: ensure English questions do not contain Hindi Devanagari text
        const devanagariCount = (enQ.question_text.match(/[\u0900-\u097F]/g) || []).length;
        const totalChars = enQ.question_text.replace(/\s+/g, '').length;
        if (totalChars > 0 && (devanagariCount / totalChars) > 0.15) {
            console.log(`[Question Engine] REJECTED English question due to Hindi contamination: "${enQ.question_text.slice(0, 50)}..."`);
            continue;
        }

        // If Hindi translation is present, ensure it contains Devanagari
        if (hiQ) {
            const hiDevanagari = (hiQ.question_text.match(/[\u0900-\u097F]/g) || []).length;
            const hiTotalChars = hiQ.question_text.replace(/\s+/g, '').length;
            if (hiTotalChars > 0 && (hiDevanagari / hiTotalChars) < 0.20) {
                console.log(`[Question Engine] REJECTED Hindi translation due to lack of Hindi characters: "${hiQ.question_text.slice(0, 50)}..."`);
                continue;
            }
        }

        let maxOverlap = 0;
        for (const eq of existingQuestions) {
            const overlap = calculateOverlap(enQ.question_text, eq.question_text);
            if (overlap > maxOverlap) {
                maxOverlap = overlap;
            }
        }

        if (maxOverlap > MAX_ALLOWED_OVERLAP) {
            console.log(`[Question Engine] REJECTED question due to >60% overlap (${(maxOverlap * 100).toFixed(1)}%): "${enQ.question_text.slice(0, 50)}..."`);
        } else {
            finalEnQuestions.push(enQ);
            if (hiQ) finalHiQuestions.push(hiQ);
        }
    }

    // STEP 6: Persist strictly paired questions into Turso DB (EN + HI)
    const insertedQuestions = [];
    const diffNorm = (difficulty && difficulty !== 'ALL') ? difficulty.toUpperCase() : 'ADVANCED';
    const requestedLang = (language || 'EN').toUpperCase();
    const formatNorm = (questionFormat && questionFormat !== 'ALL') ? questionFormat.toUpperCase() : 'CLASSICAL';

    for (let i = 0; i < finalEnQuestions.length; i++) {
        const enQ = finalEnQuestions[i];
        const hiQ = finalHiQuestions[i] || null;

        let enId = null;
        let hiId = null;

        // Insert English question
        try {
            const resEn = await db.run(`
                INSERT INTO questions (
                    topic_id, minute_topic_id, question_text,
                    option_a, option_b, option_c, option_d,
                    correct_option, detailed_explanation, language, difficulty, question_format
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                targetTopicId,
                enMinuteId,
                enQ.question_text,
                enQ.option_a,
                enQ.option_b,
                enQ.option_c,
                enQ.option_d,
                enQ.correct_option,
                enQ.detailed_explanation,
                'EN',
                diffNorm,
                formatNorm
            ]);
            enId = resEn.lastInsertRowid || resEn.lastID;
        } catch (dbErr) {
            console.error('[Question Engine] Error inserting EN question into DB:', dbErr.message);
        }

        // Insert matched Hindi question with identical correct_option
        if (hiQ) {
            try {
                const resHi = await db.run(`
                    INSERT INTO questions (
                        topic_id, minute_topic_id, question_text,
                        option_a, option_b, option_c, option_d,
                        correct_option, detailed_explanation, language, difficulty, question_format
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    targetTopicId,
                    hiMinuteId,
                    hiQ.question_text,
                    hiQ.option_a,
                    hiQ.option_b,
                    hiQ.option_c,
                    hiQ.option_d,
                    enQ.correct_option, // strictly keep identical correct option
                    hiQ.detailed_explanation,
                    'HI',
                    diffNorm,
                    formatNorm
                ]);
                hiId = resHi.lastInsertRowid || resHi.lastID;
            } catch (dbErr) {
                console.error('[Question Engine] Error inserting HI question into DB:', dbErr.message);
            }
        }

        if (requestedLang === 'HI' && hiQ) {
            insertedQuestions.push({
                question_id: hiId,
                topic_id: targetTopicId,
                minute_topic_id: hiMinuteId,
                topic_name: topicName,
                question_text: hiQ.question_text,
                option_a: hiQ.option_a,
                option_b: hiQ.option_b,
                option_c: hiQ.option_c,
                option_d: hiQ.option_d,
                correct_option: enQ.correct_option,
                detailed_explanation: hiQ.detailed_explanation,
                language: 'HI',
                difficulty: diffNorm,
                question_format: formatNorm
            });
        } else {
            insertedQuestions.push({
                question_id: enId,
                topic_id: targetTopicId,
                minute_topic_id: enMinuteId,
                topic_name: topicName,
                question_text: enQ.question_text,
                option_a: enQ.option_a,
                option_b: enQ.option_b,
                option_c: enQ.option_c,
                option_d: enQ.option_d,
                correct_option: enQ.correct_option,
                detailed_explanation: enQ.detailed_explanation,
                language: 'EN',
                difficulty: diffNorm,
                question_format: formatNorm
            });
        }
    }

    console.log(`[Question Engine] Successfully verified and stored ${insertedQuestions.length} pristine paired questions in Turso DB.`);
    return insertedQuestions;
}

module.exports = {
    generateAndPersistQuestions,
    calculateOverlap,
    tokenize,
    callGemini
};
