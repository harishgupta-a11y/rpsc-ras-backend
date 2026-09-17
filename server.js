// Helper to extract PNG width and height from base64 string
function getPngDimensions(base64Str) {
    try {
        const matches = base64Str.match(/^data:image\/png;base64,(.+)$/);
        const data = matches ? matches[1] : base64Str;
        const buffer = Buffer.from(data, 'base64');
        
        // Check PNG signature: 89 50 4E 47 0D 0A 1A 0A
        if (buffer.readUInt32BE(0) === 0x89504E47 && buffer.readUInt32BE(4) === 0x0D0A1A0A) {
            const width = buffer.readUInt32BE(16);
            const height = buffer.readUInt32BE(20);
            return { width, height };
        }
    } catch (e) {
        console.error("Failed to parse PNG dimensions:", e.message);
    }
    return null;
}

// RPSC RAS Exam Prep Backend Service
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const mammoth = require('mammoth-plus');
const { MathMLToLaTeX } = require('mathml-to-latex');
const { Document, Packer, Paragraph, TextRun } = require('docx');
const db = require('./database/db');
const aiEngine = require('./ai_engine');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cloudWorker = require('./continuous_worker');



// Helper to convert raw LaTeX expressions ($...$ and $...$) to base64 images on ingest
async function convertLaTeXTextToImages(text) {
    if (!text) return "";
    
    let processed = text;
    
    // 1. Process block equations: $ ... $
    const blockRegex = /\$\$([\s\S]*?)\$\$/g;
    const blockMatches = [...processed.matchAll(blockRegex)];
    for (const match of blockMatches) {
        const fullFormula = match[0];
        const formulaText = match[1].trim();
        if (formulaText) {
            try {
                const encoded = encodeURIComponent(formulaText);
                const url = `https://latex.codecogs.com/png.image?\\dpi{150}\\bg{transparent}${encoded}`;
                const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 10000 });
                if (response.status === 200) {
                    const base64 = Buffer.from(response.data).toString('base64');
                    // Block equations wrapped in newlines
                    processed = processed.replace(fullFormula, `\n[IMAGE:math:data:image/png;base64,${base64}]\n`);
                }
            } catch (err) {
                console.error("[LaTeX Block Convert Failed]", formulaText, err.message);
            }
        }
    }
    
    // 2. Process inline equations: $ ... $
    const inlineRegex = /\$([^\$\n]+?)\$/g;
    const inlineMatches = [...processed.matchAll(inlineRegex)];
    for (const match of inlineMatches) {
        const fullFormula = match[0];
        const formulaText = match[1].trim();
        // Skip currency or non-equation values (like $15 or $2460)
        if (formulaText && !/^\d+$/.test(formulaText) && !formulaText.startsWith('₹') && !/^[0-9\s,\.]+$/.test(formulaText)) {
            try {
                const encoded = encodeURIComponent(formulaText);
                const url = `https://latex.codecogs.com/png.image?\\dpi{150}\\bg{transparent}${encoded}`;
                const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 10000 });
                if (response.status === 200) {
                    const base64 = Buffer.from(response.data).toString('base64');
                    // Inline equations kept inline
                    processed = processed.replace(fullFormula, `[IMAGE:math:data:image/png;base64,${base64}]`);
                }
            } catch (err) {
                console.error("[LaTeX Inline Convert Failed]", formulaText, err.message);
            }
        }
    }
    
    return processed;
}

const app = express();
const PORT = process.env.PORT || 5000;

// Enable CORS and JSON parsing with 50mb payload limits
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Serve desktop web application & admin dashboard
app.use(express.static(path.join(__dirname, 'public')));
app.use('/simulator', express.static(path.join(__dirname, 'simulator')));

// Root test & gateway endpoints
app.get('/app', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/api', (req, res) => {
    res.status(200).json({ status: "online", message: "RPSC RAS Backend API Gateway is running." });
});

// Admin generation status API for live progress tracking
app.get('/api/admin/generation-status', async (req, res) => {
    try {
        const totalRows = await db.all(`SELECT count(*) as count, language FROM questions GROUP BY language`);
        const diffRows = await db.all(`SELECT count(*) as count, difficulty FROM questions GROUP BY difficulty`);
        const subjectRows = await db.all(`
            SELECT s.subject_id, s.subject_name,
                   count(q.question_id) as total_questions,
                   sum(CASE WHEN q.language = 'EN' THEN 1 ELSE 0 END) as en_count,
                   sum(CASE WHEN q.language = 'HI' THEN 1 ELSE 0 END) as hi_count
            FROM subjects s
            LEFT JOIN units u ON s.subject_id = u.subject_id
            LEFT JOIN topics t ON u.unit_id = t.unit_id
            LEFT JOIN questions q ON t.topic_id = q.topic_id
            GROUP BY s.subject_id, s.subject_name
            ORDER BY s.subject_id
        `);
        const topicRows = await db.all(`
            SELECT t.topic_id, t.topic_name, u.subject_id,
                   count(q.question_id) as total_questions,
                   sum(CASE WHEN q.language = 'EN' THEN 1 ELSE 0 END) as en_count,
                   sum(CASE WHEN q.language = 'HI' THEN 1 ELSE 0 END) as hi_count
            FROM topics t
            JOIN units u ON t.unit_id = u.unit_id
            LEFT JOIN questions q ON t.topic_id = q.topic_id
            GROUP BY t.topic_id, t.topic_name, u.subject_id
            ORDER BY u.subject_id, t.topic_id
        `);

        let workerStatus = cloudWorker.getWorkerStatus();
        const statusPath = path.join(__dirname, 'public', 'generation_status.json');
        if (fs.existsSync(statusPath)) {
            try {
                const fileStatus = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
                workerStatus = { ...fileStatus, ...workerStatus };
            } catch (e) {}
        }

        res.status(200).json({
            status: "success",
            timestamp: new Date().toISOString(),
            totals: totalRows,
            difficulties: diffRows,
            subjects: subjectRows,
            topics: topicRows,
            worker: workerStatus
        });
    } catch (err) {
        console.error("Error fetching generation status:", err.message);
        res.status(500).json({ error: err.message });
    }
});

// Cloud background worker control endpoints
app.post('/api/admin/worker/start', (req, res) => {
    try {
        const result = cloudWorker.startWorker();
        res.status(200).json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/worker/stop', (req, res) => {
    try {
        const result = cloudWorker.stopWorker();
        res.status(200).json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/admin/worker/status', (req, res) => {
    try {
        const status = cloudWorker.getWorkerStatus();
        res.status(200).json(status);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Set up Multer for Admin file uploads (in-memory buffer storage with 50MB limit)
const storage = multer.memoryStorage();
const upload = multer({ 
    storage: storage,
    limits: { fileSize: 50 * 1024 * 1024 }
});

// --- Middleware: Subscription Check Gatekeeper ---
async function checkSubscription(req, res, next) {
    const mobileHeader = req.headers['x-user-mobile'];
    
    const ADMIN_MOBILES = ['9876543210', '9660672673'];
    if (ADMIN_MOBILES.includes(mobileHeader)) {
        try {
            let adminUser = await db.getUserByMobile(mobileHeader);
            const farFuture = Date.now() + 365 * 24 * 60 * 60 * 1000; // 1 Year subscription
            if (!adminUser || !adminUser.expiry_timestamp || adminUser.expiry_timestamp < Date.now()) {
                if (!adminUser) {
                    await db.createUser(mobileHeader);
                }
                await db.updateUserSubscription(mobileHeader, farFuture, 'Admin Premium Plan');
                adminUser = await db.getUserByMobile(mobileHeader);
            }
            req.user = adminUser;
            return next();
        } catch (adminErr) {
            console.error("Admin user initialization failed:", adminErr.message);
        }
    }

    if (!mobileHeader) {
        return res.status(401).json({ error: "Authentication required. X-User-Mobile header missing." });
    }

    try {
        const user = await db.getUserByMobile(mobileHeader);
        if (!user) {
            return res.status(404).json({ error: "User not found. Please log in first." });
        }

        // Verify active subscription plan and expiry timestamp
        const now = Date.now();
        if (!user.expiry_timestamp || user.expiry_timestamp < now) {
            // Reset expired status implicitly
            if (user.expiry_timestamp) {
                await db.updateUserSubscription(mobileHeader, null);
            }
            return res.status(402).json({
                error: "Subscription Expired or Invalid",
                code: "SUBSCRIPTION_REQUIRED",
                message: "Active subscription plan required to access this resource."
            });
        }

        req.user = user;
        next();
    } catch (err) {
        res.status(500).json({ error: "Gatekeeper check failed: " + err.message });
    }
}

// --- Auth Routes (Passwordless OTP) ---
app.post('/api/auth/otp-request', (req, res) => {
    const { mobileNumber } = req.body;
    if (!mobileNumber || mobileNumber.length < 10) {
        return res.status(400).json({ error: "Valid 10-digit mobile number is required." });
    }

    // Generate simulated OTP
    const generatedOTP = "1234";
    console.log(`[Auth] OTP for ${mobileNumber} sent: ${generatedOTP}`);

    return res.status(200).json({
        message: "OTP sent successfully to your mobile number.",
        simulatedOTP: generatedOTP
    });
});

app.post('/api/auth/otp-verify', async (req, res) => {
    const { mobileNumber, otp } = req.body;
    if (!mobileNumber || !otp) {
        return res.status(400).json({ error: "Mobile number and OTP are required." });
    }

    if (otp !== "1234") {
        return res.status(401).json({ error: "Invalid OTP. Please enter '1234' to verify." });
    }

    try {
        let user = await db.getUserByMobile(mobileNumber);
        if (!user) {
            await db.createUser(mobileNumber);
            // Grant free 24-hour trial subscription automatically on registration
            const trialExpiry = Date.now() + 24 * 60 * 60 * 1000;
            await db.updateUserSubscription(mobileNumber, trialExpiry, '24-Hour Free Trial');
            user = await db.getUserByMobile(mobileNumber);
            console.log(`[Auth] Created new user with 24h free trial: ${mobileNumber}`);
        }

        const now = Date.now();
        const isSubscribed = user.expiry_timestamp && user.expiry_timestamp > now;

        return res.status(200).json({
            message: "OTP Verified successfully.",
            user: {
                user_id: user.user_id,
                mobile_number: user.mobile_number,
                subscription_status: !!isSubscribed,
                expiry_timestamp: user.expiry_timestamp,
                active_plan: user.active_plan || '24-Hour Free Trial',
                has_used_trial: user.has_used_trial === 1
            }
        });
    } catch (err) {
        res.status(500).json({ error: "OTP Verification failed: " + err.message });
    }
});

// --- GET user subscription status ---
app.get('/api/user/status', async (req, res) => {
    const mobile = req.query.mobileNumber;
    if (!mobile) {
        return res.status(400).json({ error: "Mobile number is required." });
    }
    try {
        const user = await db.getUserByMobile(mobile);
        if (!user) {
            return res.status(404).json({ error: "User not found." });
        }
        const now = Date.now();
        const isSubscribed = user.expiry_timestamp && user.expiry_timestamp > now;
        res.status(200).json({
            isSubscribed: !!isSubscribed,
            expiry_timestamp: user.expiry_timestamp,
            active_plan: user.active_plan,
            has_used_trial: user.has_used_trial === 1
        });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch user status: " + err.message });
    }
});

// --- Subscription Gateway Routes ---
app.post('/api/subscription/purchase', async (req, res) => {
    const { mobileNumber, planId } = req.body; // PlanId: 1 (1 Day), 7 (7 Days), 30 (30 Days), 90 (90 Days)
    if (!mobileNumber || !planId) {
        return res.status(400).json({ error: "Mobile number and Plan ID are required." });
    }

    try {
        const user = await db.getUserByMobile(mobileNumber);
        if (!user) {
            return res.status(404).json({ error: "User not found." });
        }

        let durationDays = 1;
        let cost = 1.00;
        
        if (planId === 1) {
            if (user.has_used_trial === 1) {
                return res.status(400).json({ error: "Trial plan is only available once per user." });
            }
            durationDays = 1;
            cost = 1.00;
            await db.setUserTrialUsed(mobileNumber);
        } else if (planId === 7) {
            durationDays = 7;
            cost = 7.00;
        } else if (planId === 30) {
            durationDays = 30;
            cost = 30.00;
        } else if (planId === 90) {
            durationDays = 90;
            cost = 80.00;
        } else {
            return res.status(400).json({ error: "Invalid Plan ID specified." });
        }

        const expiryTime = Date.now() + durationDays * 24 * 60 * 60 * 1000;
        let planName = '24-Hour Free Trial';
        if (planId === 7) planName = '7-Day Weekly Premium';
        else if (planId === 30) planName = '30-Day Monthly Premium';
        else if (planId === 90) planName = '90-Day Quarterly Premium';

        await db.updateUserSubscription(mobileNumber, expiryTime, planName);

        console.log(`[Billing] Plan purchased: ${durationDays} Days (₹${cost} INR) for user: ${mobileNumber}`);

        return res.status(200).json({
            message: `Plan activated successfully for ${durationDays} days.`,
            expiry_timestamp: expiryTime,
            active_plan: planName,
            cost: cost,
            has_used_trial: planId === 1 ? true : (user.has_used_trial === 1)
        });
    } catch (err) {
        res.status(500).json({ error: "Purchase transaction failed: " + err.message });
    }
});

// --- Exams List ---
app.get('/api/exams', async (req, res) => {
    try {
        const exams = await db.getExams();
        res.status(200).json({ exams });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch exams: " + err.message });
    }
});

// --- Total Questions Count Stats (Live Dynamic Counter) ---
app.get('/api/stats/total-questions', async (req, res) => {
    try {
        const qRow = await db.all('SELECT count(*) as total FROM questions');
        const pyqRow = await db.all('SELECT count(*) as total FROM pyq_questions');
        const actualCount = (qRow?.[0]?.total || 0) + (pyqRow?.[0]?.total || 0);
        // Base target question bank is 45,000; scales dynamically as questions grow
        const total = Math.max(actualCount, 45000);
        res.status(200).json({ 
            total_questions: total,
            actual_db_questions: actualCount,
            formatted: total.toLocaleString('en-IN') + '+'
        });
    } catch (err) {
        res.status(200).json({ 
            total_questions: 45000, 
            actual_db_questions: 0,
            formatted: '45,000+' 
        });
    }
});

// --- Syllabus Info (Gated) ---
app.get('/api/syllabus', async (req, res) => {
    const examTier = req.query.tier || 'PRE'; // PRE or MAINS
    const language = req.query.language || req.headers['x-user-language'] || 'EN';
    const examCode = req.query.examCode || req.headers['x-exam-code'] || 'RPSC';
    try {
        const syllabus = await db.getFullSyllabus(examTier, language, examCode);
        res.status(200).json({ syllabus, subjects: syllabus });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch syllabus: " + err.message });
    }
});

app.get('/api/syllabus/dynamic', async (req, res) => {
    const examTier = req.query.tier || 'PRE'; // PRE or MAINS
    const language = req.query.language || req.headers['x-user-language'] || 'EN';
    const examCode = req.query.examCode || req.headers['x-exam-code'] || 'RPSC';
    try {
        let subjects = [];
        const nameCol = language === 'HI' ? 'subject_name_hi' : 'subject_name';
        const unitNameCol = language === 'HI' ? 'unit_name_hi' : 'unit_name';
        const topicNameCol = language === 'HI' ? 'topic_name_hi' : 'topic_name';

        if (examTier === 'PRE') {
            // Only fetch Current Affairs (subject_id = 11)
            subjects = await db.all(`SELECT subject_id, tier_type, COALESCE(${nameCol}, subject_name) as subject_name FROM subjects WHERE subject_id = 11 AND exam_code = ?`, [examCode]);
            for (const sub of subjects) {
                sub.pyq_count = 0;
                const units = await db.all(`SELECT unit_id, subject_id, COALESCE(${unitNameCol}, unit_name) as unit_name FROM units WHERE subject_id = ?`, [sub.subject_id]);
                let flatTopics = [];
                for (const unit of units) {
                    const topics = await db.all(`SELECT topic_id, unit_id, COALESCE(${topicNameCol}, topic_name) as topic_name FROM topics WHERE unit_id = ?`, [unit.unit_id]);
                    for (const t of topics) {
                        t.pyq_count = 0;
                        const subtopics = await db.all("SELECT minute_topic_id, topic_id, minute_topic_name FROM minute_topics WHERE topic_id = ? AND language = ?", [t.topic_id, language]);
                        t.minute_topics = subtopics;
                    }
                    unit.topics = topics;
                    flatTopics = flatTopics.concat(topics);
                }
                sub.units = units;
                sub.topics = flatTopics;
            }
        } else {
            // Fetch MAINS subjects
            subjects = await db.all(`SELECT subject_id, tier_type, COALESCE(${nameCol}, subject_name) as subject_name FROM subjects WHERE tier_type = 'MAINS' AND exam_code = ?`, [examCode]);
            for (const sub of subjects) {
                sub.pyq_count = 0;
                const units = await db.all(`SELECT unit_id, subject_id, COALESCE(${unitNameCol}, unit_name) as unit_name FROM units WHERE subject_id = ?`, [sub.subject_id]);
                let flatTopics = [];
                for (const unit of units) {
                    const topics = await db.all(`SELECT topic_id, unit_id, COALESCE(${topicNameCol}, topic_name) as topic_name FROM topics WHERE unit_id = ?`, [unit.unit_id]);
                    for (const t of topics) {
                        t.pyq_count = 0;
                        const subtopics = await db.all("SELECT minute_topic_id, topic_id, minute_topic_name FROM minute_topics WHERE topic_id = ? AND language = ?", [t.topic_id, language]);
                        t.minute_topics = subtopics;
                    }
                    unit.topics = topics;
                    flatTopics = flatTopics.concat(topics);
                }
                sub.units = units;
                sub.topics = flatTopics;
            }
        }
        res.status(200).json({ syllabus: subjects, subjects });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch dynamic syllabus: " + err.message });
    }
});

// --- YouTube Video Keyword-Matched Practice Generator ---
app.post(['/api/quiz/youtube-match', '/api/api/quiz/youtube-match', '/quiz/youtube-match'], checkSubscription, async (req, res) => {
    const { videoId, url, ytUrl, language, limit } = req.body;
    const rawInput = videoId || url || ytUrl || '';
    const lang = language || req.headers['x-user-language'] || 'HI';
    const limitVal = parseInt(limit) || 20;

    if (!rawInput) {
        return res.status(400).json({ error: "YouTube Video link or ID is required." });
    }

    try {
        console.log(`[YT Practice] Processing video input: ${rawInput}`);
        const ytInfo = await getYoutubeDetails(rawInput);
        console.log(`[YT Practice] Extracted Video Title: "${ytInfo.videoTitle}"`);

        // 1. Comprehensive RPSC/RAS Stop Words List to prevent generic cross-topic pollution
        const STOP_WORDS = new Set([
            'राजस्थान', 'आरपीएससी', 'आरएएस', 'rpsc', 'ras', 'rajasthan', '2022', '2023', '2024', '2025', '2026',
            'live', 'class', 'classes', 'part', 'episode', 'ep', 'session', 'batch', 'revision', 'target',
            'by', 'sir', 'madam', 'maam', 'special', 'super', 'marathon', 'trick', 'tricks', 'important',
            'questions', 'mcq', 'mcqs', 'quiz', 'test', 'exam', 'paper', 'complete', 'full', 'all',
            'free', 'online', 'course', 'preparation', 'prelims', 'mains', 'pre', 'gk', 'gs', 'gyan',
            'shala', 'academy', 'classes', 'utkarsh', 'parishkar', 'subhash', 'charan', 'dhundhara',
            'hindi', 'english', 'medium', 'pdf', 'notes', 'video', 'lecture', 'and', 'or', 'the', 'in', 'of',
            'for', 'to', 'with', 'from', 'at', 'on', 'a', 'an', 'is', 'are', 'was', 'were', 'के', 'का', 'की',
            'में', 'से', 'पर', 'और', 'एवं', 'व', 'को', 'लिए', 'यह', 'वह', 'है', 'हैं', 'था', 'थे', 'थी',
            'होगा', 'होगी', 'होगा', 'कर', 'करें', 'रहा', 'रही', 'रहे', 'द्वारा', 'सहित', 'विशेष', 'महत्वपूर्ण',
            'संपूर्ण', 'टॉप', 'top', 'best', 'new', 'series', 'day', 'days', 'hours', 'hour', 'minute', 'today',
            'इतिहास', 'history', 'कला', 'संस्कृति', 'culture', 'भूगोल', 'geography', 'राजव्यवस्था', 'polity', 'अर्थव्यवस्था', 'economy'
        ]);

        // 2. Tokenize video title and transcript content
        const combinedText = `${ytInfo.videoTitle || ''} ${ytInfo.contentForAi || ''}`.toLowerCase();
        const rawTokens = combinedText
            .replace(/[^\u0900-\u097Fa-zA-Z0-9\s]/g, ' ')
            .split(/\s+/)
            .map(t => t.trim())
            .filter(t => t.length >= 3 && !STOP_WORDS.has(t));

        const tokenCounts = {};
        rawTokens.forEach(tok => {
            tokenCounts[tok] = (tokenCounts[tok] || 0) + 1;
        });

        // 3. Load syllabus topics & subtopics to perform semantic syllabus mapping
        const allMinutes = await db.all('SELECT minute_topic_id, topic_id, minute_topic_name, language FROM minute_topics');
        const allTopics = await db.all('SELECT topic_id, topic_name FROM topics');

        let bestSubtopic = null;
        let highestSubScore = 0;

        for (const mt of allMinutes) {
            const mtLower = mt.minute_topic_name.toLowerCase();
            let score = 0;
            for (const [token, count] of Object.entries(tokenCounts)) {
                if (mtLower.includes(token)) {
                    score += (token.length >= 5 ? 5 : 2) * Math.min(count, 3);
                }
            }
            if (score > highestSubScore) {
                highestSubScore = score;
                bestSubtopic = mt;
            }
        }

        let bestTopic = null;
        let highestTopicScore = 0;

        for (const top of allTopics) {
            const topLower = top.topic_name.toLowerCase();
            let score = 0;
            for (const [token, count] of Object.entries(tokenCounts)) {
                if (topLower.includes(token)) {
                    score += (token.length >= 5 ? 4 : 2) * Math.min(count, 3);
                }
            }
            if (score > highestTopicScore) {
                highestTopicScore = score;
                bestTopic = top;
            }
        }

        console.log(`[YT Practice] Matching results:`, {
            subtopic: bestSubtopic ? `${bestSubtopic.minute_topic_id} - ${bestSubtopic.minute_topic_name}` : null,
            subScore: highestSubScore,
            topic: bestTopic ? `${bestTopic.topic_id} - ${bestTopic.topic_name}` : null,
            topicScore: highestTopicScore,
            significantTokens: Object.keys(tokenCounts).slice(0, 8)
        });

        let questions = [];

        // STRATEGY 1: Fetch questions directly from the matched subtopic
        if (bestSubtopic && highestSubScore >= 4) {
            questions = await db.all(
                `SELECT q.*, t.topic_name FROM questions q
                 JOIN topics t ON q.topic_id = t.topic_id
                 WHERE q.minute_topic_id = ? AND q.language = ?
                 ORDER BY RANDOM() LIMIT ?`,
                [bestSubtopic.minute_topic_id, lang, limitVal]
            );

            // If questions count is low and subtopic language differed, check paired subtopic
            if ((!questions || questions.length === 0) && bestSubtopic.language !== lang) {
                const pairedSub = allMinutes.find(m => 
                    m.topic_id === bestSubtopic.topic_id && 
                    m.language === lang && 
                    Math.abs(m.minute_topic_id - bestSubtopic.minute_topic_id) <= 2
                );
                if (pairedSub) {
                    questions = await db.all(
                        `SELECT q.*, t.topic_name FROM questions q
                         JOIN topics t ON q.topic_id = t.topic_id
                         WHERE q.minute_topic_id = ? AND q.language = ?
                         ORDER BY RANDOM() LIMIT ?`,
                        [pairedSub.minute_topic_id, lang, limitVal]
                    );
                }
            }
        }

        // STRATEGY 2: If subtopic had fewer questions or only topic matched, fetch from parent topic
        const matchedTopicId = (bestSubtopic && highestSubScore >= 4) ? bestSubtopic.topic_id : (highestTopicScore >= 3 && bestTopic ? bestTopic.topic_id : null);
        if (matchedTopicId && (!questions || questions.length < limitVal)) {
            const existingIds = (questions || []).map(q => q.question_id);
            const needed = limitVal - (questions ? questions.length : 0);
            const notInClause = existingIds.length > 0 ? `AND q.question_id NOT IN (${existingIds.join(',')})` : '';

            const topicQuestions = await db.all(
                `SELECT q.*, t.topic_name FROM questions q
                 JOIN topics t ON q.topic_id = t.topic_id
                 WHERE q.topic_id = ? AND q.language = ? ${notInClause}
                 ORDER BY RANDOM() LIMIT ?`,
                [matchedTopicId, lang, needed]
            );
            questions = [...(questions || []), ...topicQuestions];
        }

        // STRATEGY 3: Clean token search across question text (filtered strictly against stop words)
        if (!questions || questions.length === 0) {
            const specificTokens = Object.keys(tokenCounts).filter(t => t.length >= 4).slice(0, 5);
            if (specificTokens.length > 0) {
                questions = await db.getQuestionsByKeywords(specificTokens, limitVal, lang);
            }
        }

        console.log(`[YT Practice] Final matched questions count: ${questions ? questions.length : 0}`);

        // ZERO SILENT POLLUTION: If no questions match this specific video, tell the user gracefully
        if (!questions || questions.length === 0) {
            return res.status(200).json({
                video_id: ytInfo.cleanVideoId,
                video_title: ytInfo.videoTitle,
                matched: false,
                question_count: 0,
                questions: [],
                message: lang === 'EN'
                    ? `No questions found in our database matching the topic of this video ("${ytInfo.videoTitle}"). Please practice using syllabus topic navigation or try another specific lecture.`
                    : `इस वीडियो के विषय ("${ytInfo.videoTitle}") से संबंधित प्रश्न वर्तमान डेटाबेस में उपलब्ध नहीं हैं। कृपया सीधे पाठ्यक्रम हब से संबंधित टॉपिक चुनकर अभ्यास करें या कोई अन्य विशिष्ट व्याख्यान लिंक दर्ज करें।`
            });
        }

        res.status(200).json({
            video_id: ytInfo.cleanVideoId,
            video_title: ytInfo.videoTitle,
            matched: true,
            matched_topic: bestSubtopic?.minute_topic_name || bestTopic?.topic_name || null,
            question_count: questions.length,
            questions: questions
        });
    } catch (err) {
        console.error("[YT Practice] Error generating quiz:", err.message);
        res.status(500).json({ error: "Failed to generate YouTube matched quiz: " + err.message });
    }
});

async function getYoutubeDetails(rawInput) {
    const axios = require('axios');
    let cleanVideoId = rawInput.trim();
    const urlMatch = cleanVideoId.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/|youtube\.com\/shorts\/)([^"&?\/\s]+)/i);
    if (urlMatch) {
        cleanVideoId = urlMatch[1];
    }
    cleanVideoId = cleanVideoId.split('?')[0].split('&')[0];

    let videoTitle = '';
    let authorName = '';

    // 1. Fetch official YouTube oEmbed metadata (reliable, no captions required, never blocked)
    try {
        const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${cleanVideoId}&format=json`;
        const oembedRes = await axios.get(oembedUrl, { timeout: 6000 });
        if (oembedRes.data) {
            videoTitle = oembedRes.data.title || '';
            authorName = oembedRes.data.author_name || '';
        }
    } catch (oeErr) {
        console.warn('[YT Practice] oEmbed fetch note:', oeErr.message);
    }

    // 2. Try captions if present
    let transcript = '';
    try {
        const videoUrl = `https://www.youtube.com/watch?v=${cleanVideoId}`;
        const res = await axios.get(videoUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            timeout: 5000
        });
        const match = res.data.match(/"ttsRequestUrl"\s*:\s*"([^"]+)"/);
        if (match) {
            let ttsUrl = match[1].replace(/\\u0026/g, '&') + '&fmt=json3';
            const ttsRes = await axios.get(ttsUrl, { timeout: 5000 });
            if (ttsRes.data && ttsRes.data.events) {
                const segs = [];
                ttsRes.data.events.forEach(e => {
                    if (e.segs) e.segs.forEach(s => { if (s.utf8) segs.push(s.utf8.trim()); });
                });
                transcript = segs.join(' ');
            }
        }
    } catch (e) {
        // Expected for videos without subtitle tracks
    }

    const contentForAi = transcript || `${videoTitle} - ${authorName} RPSC RAS राजस्थान सामान्य ज्ञान व्याख्यान`;
    return { cleanVideoId, videoTitle, authorName, contentForAi };
}

// --- Custom MCQ Quiz Generator Route (Gated, Strict No-Repeat Guard) ---
app.all(['/api/quiz/generate', '/quiz/generate'], checkSubscription, async (req, res) => {
    const payload = req.method === 'GET' ? req.query : (req.body || {});
    const userId = payload.userId || req.query.userId || req.user?.user_id || 1;
    let topicIds = payload.topicIds || payload.topic_ids || [];
    if (typeof topicIds === 'string') {
        topicIds = topicIds.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
    }
    const minuteTopicId = payload.minuteTopicId || payload.minute_topic_id || null;
    const count = parseInt(payload.count || payload.limit) || 10;
    const language = payload.language || req.headers['x-user-language'] || 'HI';
    const difficulty = payload.difficulty || 'ALL';
    const month = (payload.month || payload.ca_month) ? parseInt(payload.month || payload.ca_month) : null;
    const year = (payload.year || payload.ca_year) ? parseInt(payload.year || payload.ca_year) : null;
    const questionFormat = payload.questionFormat || payload.question_format || 'ALL';
    const sId = payload.subjectId || payload.subject_id || req.query.subjectId || req.query.subject_id || null;

    // Direct by-IDs fetch for fast re-test of wrong/unattempted questions with zero local bloat
    let rawQuestionIds = payload.questionIds || payload.question_ids;
    if (typeof rawQuestionIds === 'string') {
        rawQuestionIds = rawQuestionIds.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
    }
    if (Array.isArray(rawQuestionIds) && rawQuestionIds.length > 0) {
        try {
            const placeholders = rawQuestionIds.map(() => '?').join(',');
            const rows = await db.all(`SELECT * FROM questions WHERE question_id IN (${placeholders})`, rawQuestionIds);
            const rowMap = new Map(rows.map(r => [r.question_id, r]));
            const ordered = rawQuestionIds.map(id => rowMap.get(id)).filter(Boolean);
            return res.status(200).json({
                user_id: userId,
                question_count: ordered.length,
                questions: ordered
            });
        } catch (idErr) {
            console.error('[Quiz Engine] Error fetching questions by IDs:', idErr.message);
            return res.status(500).json({ error: "Failed to fetch questions by IDs: " + idErr.message });
        }
    }

    try {
        console.log(`[Quiz Engine] Compiling ${count} questions. SubjectId: ${sId}, Topics:`, topicIds, `MinuteTopicId: ${minuteTopicId}`, `Language: ${language}`, `Difficulty: ${difficulty}`, `Month: ${month}`, `Year: ${year}`);
        let questions = await db.generateQuiz(userId, topicIds || [], count, language, minuteTopicId, difficulty, month, year, questionFormat, sId);

        if ((!questions || questions.length < count) && (minuteTopicId || (topicIds && topicIds.length > 0) || sId)) {
            const currentLen = (questions || []).length;
            const shortfall = count - currentLen;
            console.log(`[Quiz Engine] Insufficient questions found (${currentLen}/${count}). Triggering automatic on-demand generation with user prompt...`);
            try {
                const autoGen = require('./auto_question_generator');
                const firstTopic = (topicIds && topicIds.length > 0) ? topicIds[0] : null;
                const genCount = Math.max(shortfall, 10);
                const genQuestions = await autoGen.generateAndPersistQuestions(db, {
                    topicId: firstTopic,
                    minuteTopicId: minuteTopicId,
                    subjectId: sId,
                    language: language,
                    difficulty: difficulty,
                    questionFormat: questionFormat,
                    count: genCount
                });
                if (genQuestions && genQuestions.length > 0) {
                    if (!questions) questions = [];
                    const existingIds = new Set(questions.map(q => q.question_id));
                    for (const gq of genQuestions) {
                        if (!existingIds.has(gq.question_id) && questions.length < count) {
                            questions.push(gq);
                        }
                    }
                }
            } catch (autoErr) {
                console.error('[Quiz Engine] Automatic generation fallback error:', autoErr.message);
            }
        }

        res.status(200).json({
            user_id: userId,
            question_count: (questions || []).length,
            questions: questions || []
        });
    } catch (err) {
        res.status(500).json({ error: "Failed to generate quiz: " + err.message });
    }
});

// Dedicated By-IDs Question Retrieval Endpoint
app.all(['/api/quiz/by-ids', '/quiz/by-ids'], checkSubscription, async (req, res) => {
    const payload = req.method === 'GET' ? req.query : (req.body || {});
    let questionIds = payload.questionIds || payload.question_ids || payload.ids;
    if (typeof questionIds === 'string') {
        questionIds = questionIds.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
    }
    if (!Array.isArray(questionIds) || questionIds.length === 0) {
        return res.status(400).json({ error: "questionIds array is required." });
    }
    try {
        const placeholders = questionIds.map(() => '?').join(',');
        const rows = await db.all(`SELECT * FROM questions WHERE question_id IN (${placeholders})`, questionIds);
        const rowMap = new Map(rows.map(r => [r.question_id, r]));
        const ordered = questionIds.map(id => rowMap.get(id)).filter(Boolean);
        res.status(200).json({
            question_count: ordered.length,
            questions: ordered
        });
    } catch (err) {
        console.error('[Quiz Engine] Error in by-ids endpoint:', err.message);
        res.status(500).json({ error: "Failed to fetch questions by IDs: " + err.message });
    }
});

// --- Quiz Grading Route (Gated, logs history) ---
app.post('/api/quiz/submit', checkSubscription, async (req, res) => {
    const { userId, answers } = req.body; // answers: { questionId: chosenOption }
    if (!userId || !answers) {
        return res.status(400).json({ error: "User ID and answers are required." });
    }

    try {
        let questionIds = [];
        let answersMap = {};
        if (Array.isArray(answers)) {
            questionIds = answers.map(a => Number(a.questionId));
            answers.forEach(a => {
                answersMap[a.questionId] = a.choice;
            });
        } else {
            questionIds = Object.keys(answers).map(Number);
            answersMap = answers;
        }

        if (questionIds.length === 0) {
            return res.status(200).json({
                total: 0,
                correct: 0,
                incorrect: 0,
                skipped: 0,
                score: 0.00,
                details: []
            });
        }

        // Fetch questions from DB to grade
        const placeholders = questionIds.map(() => '?').join(',');
        let dbQuestions = await db.all(`SELECT * FROM questions WHERE question_id IN (${placeholders})`, questionIds);

        if (dbQuestions.length < questionIds.length) {
            const missingIds = questionIds.filter(id => !dbQuestions.some(q => q.question_id === id));
            if (missingIds.length > 0) {
                const pyqPlaceholders = missingIds.map(() => '?').join(',');
                const pyqs = await db.all(
                    `SELECT pyq_question_id as question_id, * FROM pyq_questions WHERE pyq_question_id IN (${pyqPlaceholders})`,
                    missingIds
                );
                dbQuestions = [...dbQuestions, ...pyqs];
            }
        }

        // Map database questions by ID for fast lookup in original order
        const dbQuestionsMap = {};
        for (const q of dbQuestions) {
            dbQuestionsMap[q.question_id] = q;
        }

        let correct = 0;
        let incorrect = 0;
        let skipped = 0;
        let omrPenalties = 0;
        const details = [];
        const timestamp = Date.now();

        for (const qId of questionIds) {
            const q = dbQuestionsMap[qId];
            if (!q) continue;

            const userChoice = answersMap[qId];
            
            // Log attempt to history table
            await db.saveQuizAttempt(userId, qId, timestamp);

            if (!userChoice) {
                omrPenalties++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: null,
                    correct_answer: q.correct_option,
                    is_correct: false,
                    is_skipped: true,
                    explanation: q.detailed_explanation
                });
            } else if (userChoice === '5' || userChoice.toUpperCase() === 'E') {
                skipped++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: 'E',
                    correct_answer: q.correct_option,
                    is_correct: false,
                    is_skipped: true,
                    explanation: q.detailed_explanation
                });
            } else if (userChoice === q.correct_option) {
                correct++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: userChoice,
                    correct_answer: q.correct_option,
                    is_correct: true,
                    is_skipped: false,
                    explanation: q.detailed_explanation
                });
            } else {
                incorrect++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: userChoice,
                    correct_answer: q.correct_option,
                    is_correct: false,
                    is_skipped: false,
                    explanation: q.detailed_explanation
                });
            }
        }

        // Dynamic Marking based on DB settings (Default: +1.33 for correct, -0.44 for wrong/blank)
        const settings = await getSettingsFromDb();
        const correctVal = parseFloat(settings.quizCorrectMarks) || 1.3333;
        const negativeVal = parseFloat(settings.quizNegativeMarks) || 0.4444;
        
        const isPractice = req.body.isPracticeMode === true || 
                           (req.body.title && (req.body.title.startsWith("Practice:") || req.body.title.startsWith("PYQs:")));

        // Correct answer gets +correctVal, wrong answer gets -negativeVal
        // For practice mode, blank questions are counted as skipped and do NOT cause disqualification or negative marks
        const totalMarks = isPractice
            ? ((correct * correctVal) - (incorrect * negativeVal))
            : ((correct * correctVal) - (incorrect * negativeVal) - (omrPenalties * negativeVal));
        const roundedScore = Math.max(0, Math.round(totalMarks * 100) / 100);
        const isDisqualified = !isPractice && (omrPenalties > (dbQuestions.length * 0.1));
        
        let attemptTitle = req.body.title || "Practice Quiz";
        if (!req.body.title && dbQuestions.length > 0) {
            const firstQ = dbQuestions[0];
            const topicRow = await db.get("SELECT topic_name FROM topics WHERE topic_id = ?", [firstQ.topic_id]);
            if (topicRow) {
                attemptTitle = `Practice: ${topicRow.topic_name}`;
            }
        }
        const timeTakenSeconds = req.body.timeTakenSeconds || 0;

        // Log attempt to global history table
        await db.saveAttemptRecord(
            userId,
            'PRACTICE',
            attemptTitle,
            isDisqualified ? 0.00 : roundedScore,
            correct,
            isPractice ? incorrect : (incorrect + omrPenalties),
            dbQuestions.length,
            timeTakenSeconds
        );

        return res.status(200).json({
            total: dbQuestions.length,
            correct: correct,
            incorrect: incorrect,
            skipped: isPractice ? (skipped + omrPenalties) : skipped,
            omrPenalties: isPractice ? 0 : omrPenalties,
            isDisqualified: isDisqualified,
            score: isDisqualified ? 0.00 : roundedScore,
            details: details
        });

    } catch (err) {
        res.status(500).json({ error: "Failed to grade quiz: " + err.message });
    }
});

// --- Online Group Challenge Endpoints ---

// 1. Create a challenge room (Open for study groups)
app.post('/api/quiz/challenge/create', async (req, res) => {
    const { creatorMobile, creatorName, topicIds, minuteTopicId, count, language, difficulty, subjectName, topicName, questionFormat, examId, isPyq } = req.body;
    const lang = language || req.headers['x-user-language'] || 'HI';
    const questionCount = parseInt(count) || 10;
    const diff = difficulty || 'ALL';

    try {
        console.log(`[Challenge Engine] Creating challenge for ${creatorName || 'Host'}. Questions: ${questionCount}`);
        let questions = [];

        if (examId) {
            questions = await db.all(
                "SELECT pyq_question_id as question_id, * FROM pyq_questions WHERE exam_id = ? AND language = ? ORDER BY RANDOM() LIMIT ?",
                [examId, lang, questionCount]
            );
        } else if (isPyq && minuteTopicId) {
            questions = await db.all(
                "SELECT pyq_question_id as question_id, * FROM pyq_questions WHERE minute_topic_id = ? AND language = ? ORDER BY RANDOM() LIMIT ?",
                [minuteTopicId, lang, questionCount]
            );
        }

        if (!questions || questions.length === 0) {
            questions = await db.generateQuiz(null, topicIds || [], questionCount, lang, minuteTopicId, diff, null, null, questionFormat || 'ALL');
        }

        if ((!questions || questions.length === 0) && (minuteTopicId || (topicIds && topicIds.length > 0))) {
            try {
                const autoGen = require('./auto_question_generator');
                const firstTopic = (topicIds && topicIds.length > 0) ? topicIds[0] : null;
                const genQuestions = await autoGen.generateAndPersistQuestions(db, {
                    topicId: firstTopic,
                    minuteTopicId: minuteTopicId,
                    language: lang,
                    difficulty: diff,
                    questionFormat: questionFormat || 'ALL',
                    count: Math.max(questionCount, 10)
                });
                if (genQuestions && genQuestions.length > 0) {
                    questions = genQuestions.slice(0, questionCount);
                }
            } catch (autoErr) {
                console.error('[Challenge Engine] On-demand auto-generation error:', autoErr.message);
            }
        }

        if (!questions || questions.length === 0) {
            const isHi = lang === 'HI';
            const specificMsg = minuteTopicId 
                ? (isHi ? "इस सब-टॉपिक में अभी प्रश्न उपलब्ध नहीं हैं। कृपया प्रश्न युक्त सब-टॉपिक चुनें।" : "No questions currently available in this sub-topic. Please select another subtopic.")
                : (isHi ? "चयनित विषय या टॉपिक में प्रश्न उपलब्ध नहीं हैं। कृपया प्रश्न युक्त टॉपिक चुनें।" : "No questions found matching this selection. Please pick an active topic.");
            return res.status(400).json({ error: specificMsg });
        }

        const questionIds = questions.map(q => q.question_id);
        const challenge = await db.createChallenge({
            creatorMobile: creatorMobile || req.headers['x-user-mobile'],
            creatorName: creatorName || 'Aspirant',
            subjectName: subjectName || 'RPSC RAS Practice',
            topicName: topicName || 'General Mock',
            questionIds: questionIds,
            questionCount: questions.length,
            difficulty: diff,
            language: lang
        });

        res.status(200).json({
            success: true,
            challenge: challenge,
            questions: questions
        });
    } catch (err) {
        console.error("[Challenge Engine] Create error:", err);
        res.status(500).json({ error: "Failed to create challenge: " + err.message });
    }
});

// 2. Fetch challenge by room code (Open for any invited friend)
app.get('/api/quiz/challenge/:roomCode', async (req, res) => {
    const roomCode = req.params.roomCode;
    if (!roomCode) {
        return res.status(400).json({ error: "Room code is required." });
    }

    try {
        const result = await db.getChallengeByCode(roomCode);
        if (!result || !result.challenge) {
            return res.status(404).json({ error: "इस कोड से कोई चुनौती नहीं मिली। कृपया कोड जांचें।" });
        }

        if (result.challenge.expires_at && Date.now() > result.challenge.expires_at) {
            return res.status(410).json({ error: "यह टेस्ट चुनौती समाप्त हो चुकी है (Expired)।" });
        }

        res.status(200).json(result);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch challenge: " + err.message });
    }
});

// 3. Submit challenge test attempt & get instant rank (Open for friends)
app.post('/api/quiz/challenge/submit', async (req, res) => {
    const { roomCode, userMobile, userName, answers, timeTakenSeconds } = req.body;
    if (!roomCode || !answers) {
        return res.status(400).json({ error: "Room code and answers are required." });
    }

    const participantMobile = userMobile || req.headers['x-user-mobile'] || '9876543210';

    // Auto-create user in DB if friend is new to the app
    try {
        let existingUser = await db.getUserByMobile(participantMobile);
        if (!existingUser) {
            await db.createUser(participantMobile);
        }
    } catch (_) {}

    try {
        const challengeData = await db.getChallengeByCode(roomCode);
        if (!challengeData || !challengeData.questions) {
            return res.status(404).json({ error: "Challenge not found." });
        }

        const questions = challengeData.questions;
        let correct = 0;
        let incorrect = 0;
        let skipped = 0;
        let omrPenalties = 0;

        let answersMap = {};
        if (Array.isArray(answers)) {
            answers.forEach(a => { answersMap[a.questionId] = a.choice; });
        } else {
            answersMap = answers;
        }

        let details = [];
        questions.forEach(q => {
            const userChoice = answersMap[q.question_id];
            const rawCorrect = String(q.correct_option || '').trim().toUpperCase();
            let isCorrect = false;
            let isSkipped = false;

            if (!userChoice) {
                omrPenalties++;
                isSkipped = true;
            } else if (userChoice === '5' || userChoice.toUpperCase() === 'E') {
                skipped++;
                isSkipped = true;
            } else {
                const choiceStr = String(userChoice).trim().toUpperCase();
                if (choiceStr === rawCorrect) {
                    correct++;
                    isCorrect = true;
                } else {
                    incorrect++;
                }
            }

            details.push({
                question_id: q.question_id,
                question_text: q.question_text,
                option_a: q.option_a,
                option_b: q.option_b,
                option_c: q.option_c,
                option_d: q.option_d,
                user_answer: userChoice || 'UNANSWERED',
                correct_answer: rawCorrect,
                is_correct: isCorrect,
                is_skipped: isSkipped,
                explanation: q.detailed_explanation
            });
        });

        // Official RPSC RAS Marking (+1.33 correct, -0.44 penalty)
        const totalMarks = (correct * 1.3333) - (incorrect * 0.4444) - (omrPenalties * 0.4444);
        const finalScore = Math.round(totalMarks * 100) / 100;

        await db.submitChallengeResult({
            roomCode: roomCode,
            userMobile: userMobile || req.headers['x-user-mobile'],
            userName: userName || 'Aspirant',
            score: finalScore,
            correctCount: correct,
            incorrectCount: incorrect + omrPenalties,
            skippedCount: skipped,
            timeTakenSeconds: timeTakenSeconds || 0
        });

        const leaderboard = await db.getChallengeLeaderboard(roomCode);
        const myEntry = leaderboard.find(p => p.user_name === (userName || 'Aspirant')) || { rank: 1 };

        res.status(200).json({
            success: true,
            score: finalScore,
            correct: correct,
            incorrect: incorrect + omrPenalties,
            skipped: skipped,
            rank: myEntry.rank,
            total_participants: leaderboard.length,
            leaderboard: leaderboard,
            details: details
        });
    } catch (err) {
        console.error("[Challenge Engine] Submit error:", err);
        res.status(500).json({ error: "Failed to submit challenge: " + err.message });
    }
});

// 4. Get live leaderboard for room code (Open for everyone with code)
app.get('/api/quiz/challenge/leaderboard/:roomCode', async (req, res) => {
    const roomCode = req.params.roomCode;
    if (!roomCode) {
        return res.status(400).json({ error: "Room code is required." });
    }

    try {
        const leaderboard = await db.getChallengeLeaderboard(roomCode);
        res.status(200).json({ room_code: roomCode, leaderboard });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch leaderboard: " + err.message });
    }
});

// --- Admin Route: Download empty docx templates ---
app.get('/api/admin/download-template', async (req, res) => {
    const subjectId = req.query.subject_id || '999';
    const topicId = req.query.topic_id || '999';
    const language = req.query.language || 'EN';

    try {
        const isHi = language === 'HI';
        const doc = new Document({
            sections: [{
                properties: {},
                children: [
                    new Paragraph({
                        children: [
                            new TextRun({ text: isHi ? "आरपीएससी आरएएस प्रश्न आयात टेम्पलेट (बहुविकल्पीय)" : "RPSC RAS Question Ingestion Template", bold: true, size: 28 }),
                        ],
                    }),
                    new Paragraph({
                        children: [
                            new TextRun({ text: isHi ? `सब्जेक्ट आईडी: ${subjectId}` : `Subject ID: ${subjectId}`, italics: true }),
                        ],
                    }),
                    new Paragraph({
                        children: [
                            new TextRun({ text: isHi ? `टॉपIC आईडी: ${topicId}` : `Topic ID: ${topicId}`, italics: true }),
                        ],
                    }),
                    new Paragraph({ text: "" }),
                    new Paragraph({
                        children: [
                            new TextRun({ 
                                text: isHi 
                                    ? "निर्देश: एकाधिक प्रश्न जोड़ने के लिए नीचे दिए गए ब्लॉक को कॉपी-पेस्ट करें। ट्रिगर्स (Q., A), B), C), D), Correct:, Explanation:) को न बदलें। सुनिश्चित करें कि प्रत्येक प्रश्न ब्लॉक एक खाली लाइन के साथ समाप्त हो।"
                                    : "Instructions: Copy-paste the blocks below to add multiple questions. Do not modify the triggers (Q., A), B), C), D), Correct:, Explanation:). Ensure each question block ends with a double line break.", 
                                color: "FF0000", 
                                size: 20 
                            }),
                        ],
                    }),
                    new Paragraph({ text: "" }),
                    new Paragraph({ text: isHi ? "Q. यहाँ पहला वस्तुनिष्ठ प्रश्न का पाठ लिखें?" : "Q. Write the question text here?" }),
                    new Paragraph({ text: isHi ? "A) विकल्प A का पाठ" : "A) Option A text" }),
                    new Paragraph({ text: isHi ? "B) विकल्प B का पाठ" : "B) Option B text" }),
                    new Paragraph({ text: isHi ? "C) विकल्प C का पाठ" : "C) Option C text" }),
                    new Paragraph({ text: isHi ? "D) विकल्प D का पाठ" : "D) Option D text" }),
                    new Paragraph({ text: "Correct: A" }),
                    new Paragraph({ text: isHi ? "Explanation: यहाँ विस्तृत उत्तर व्याख्या लिखें।" : "Explanation: Write the detailed answer explanation here." }),
                    new Paragraph({ text: "" }),
                    new Paragraph({ text: "---" }),
                    new Paragraph({ text: "" }),
                    new Paragraph({ text: isHi ? "Q. अगला प्रश्न पाठ यहाँ?" : "Q. Next question text here?" }),
                    new Paragraph({ text: isHi ? "A) पहला विकल्प" : "A) First Option" }),
                    new Paragraph({ text: isHi ? "B) दूसरा विकल्प" : "B) Second Option" }),
                    new Paragraph({ text: isHi ? "C) तीसरा विकल्प" : "C) Third Option" }),
                    new Paragraph({ text: isHi ? "D) चौथा विकल्प" : "D) Fourth Option" }),
                    new Paragraph({ text: "Correct: C" }),
                    new Paragraph({ text: isHi ? "Explanation: इस प्रश्न की विस्तृत व्याख्या।" : "Explanation: Detailed explanation for this question." }),
                ]
            }]
        });

        const buffer = await Packer.toBuffer(doc);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename=template_subject_${subjectId}_topic_${topicId}.docx`);
        return res.send(buffer);
    } catch (err) {
        return res.status(500).send("Template generation failed: " + err.message);
    }
});

// --- Admin Route: Download empty Mains docx templates ---
app.get('/api/admin/download-mains-template', async (req, res) => {
    const subjectId = req.query.subject_id || '999';
    const topicId = req.query.topic_id || '999';
    const language = req.query.language || 'EN';

    try {
        const isHi = language === 'HI';
        const doc = new Document({
            sections: [{
                properties: {},
                children: [
                    new Paragraph({
                        children: [
                            new TextRun({ text: isHi ? "आरपीएससी आरएएस मुख्य परीक्षा वर्णनात्मक प्रश्नोत्तर टेम्पलेट" : "RPSC RAS Mains Descriptive Q&A Ingestion Template", bold: true, size: 28 }),
                        ],
                    }),
                    new Paragraph({
                        children: [
                            new TextRun({ text: isHi ? `सब्जेक्ट आईडी: ${subjectId}` : `Subject ID: ${subjectId}`, italics: true }),
                        ],
                    }),
                    new Paragraph({
                        children: [
                            new TextRun({ text: isHi ? `टॉपिक आईडी: ${topicId}` : `Topic ID: ${topicId}`, italics: true }),
                        ],
                    }),
                    new Paragraph({ text: "" }),
                    new Paragraph({
                        children: [
                            new TextRun({ 
                                text: isHi 
                                    ? "निर्देश: एकाधिक वर्णनात्मक प्रश्न जोड़ने के लिए नीचे दिए गए ब्लॉक को कॉपी-पेस्ट करें। ट्रिगर्स (Q., Answer:) को न बदलें। सुनिश्चित करें कि प्रत्येक प्रश्न ब्लॉक एक खाली लाइन के साथ समाप्त हो।"
                                    : "Instructions: Copy-paste the blocks below to add multiple Mains descriptive Q&As. Do not modify the triggers (Q., Answer:). Ensure each question block ends with a double line break.", 
                                color: "FF0000", 
                                size: 20 
                            }),
                        ],
                    }),
                    new Paragraph({ text: "" }),
                    new Paragraph({ text: isHi ? "Q. यहाँ मुख्य परीक्षा का वर्णनात्मक प्रश्न लिखें? (जैसे: मेवाड़ के इतिहास में बप्पा रावल की राजनीतिक उपलब्धियों की चर्चा कीजिए।)" : "Q. Write the Mains descriptive question text here? (e.g. Discuss the political achievements of Bappa Rawal.)" }),
                    new Paragraph({ text: isHi ? "Answer: यहाँ आदर्श मॉडल उत्तर लिखें। आप बिंदु, पैराग्राफ और आलोचनात्मक मूल्यांकन शामिल कर सकते हैं।" : "Answer: Write the expert model answer here. You can include points, paragraphs, and critical evaluations." }),
                    new Paragraph({ text: "" }),
                    new Paragraph({ text: "---" }),
                    new Paragraph({ text: "" }),
                    new Paragraph({ text: isHi ? "Q. अगला वर्णनात्मक प्रश्न यहाँ?" : "Q. Next descriptive question here?" }),
                    new Paragraph({ text: isHi ? "Answer: अगला आदर्श मॉडल उत्तर यहाँ।" : "Answer: Next model answer goes here." }),
                ]
            }]
        });

        const buffer = await Packer.toBuffer(doc);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename=mains_template_subject_${subjectId}_topic_${topicId}.docx`);
        return res.send(buffer);
    } catch (err) {
        return res.status(500).send("Mains template generation failed: " + err.message);
    }
});

// --- Admin Route: On-Demand Dynamic Question Generation using Custom Prompts ---
app.post('/api/admin/generate-questions', async (req, res) => {
    const { topicId, minuteTopicId, subjectId, language, difficulty, questionFormat, count } = req.body;
    try {
        const autoGen = require('./auto_question_generator');
        const questions = await autoGen.generateAndPersistQuestions(db, {
            topicId: topicId ? parseInt(topicId) : null,
            minuteTopicId: minuteTopicId ? parseInt(minuteTopicId) : null,
            subjectId: subjectId ? parseInt(subjectId) : null,
            language: language || 'HI',
            difficulty: difficulty || 'ADVANCED',
            questionFormat: questionFormat || 'CLASSICAL',
            count: parseInt(count) || 20
        });
        return res.status(200).json({
            success: true,
            generated_count: questions.length,
            questions: questions
        });
    } catch (err) {
        console.error('[Admin] Question generation error:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

// --- Admin Route: Upload and Ingest Mains Questions ---
app.post('/api/admin/upload-mains-questions', async (req, res) => {
    return res.status(400).json({ error: "File upload is deprecated. Please use the Google Doc link ingestion pipeline." });
});


// --- Admin Route: Generate and Seed Questions from PDF via Gemini AI ---
app.post('/api/admin/generate-questions-from-pdf', upload.array('pdfFiles'), async (req, res) => {
    const tier = req.body.tier || 'PRE'; // 'PRE' or 'MAINS'
    let topicId = req.body.topicId ? parseInt(req.body.topicId) : null;
    const minuteTopicId = req.body.minuteTopicId ? parseInt(req.body.minuteTopicId) : null;
    const count = req.body.count ? parseInt(req.body.count) : (tier === 'PRE' ? 20 : 10);
    const difficulty = req.body.difficulty || 'FOUNDATION';

    if (!topicId && minuteTopicId) {
        const mt = await db.get("SELECT topic_id FROM minute_topics WHERE minute_topic_id = ?", [minuteTopicId]);
        if (mt) topicId = mt.topic_id;
    }

    if (!topicId) {
        return res.status(400).json({ error: "Topic ID is required." });
    }

    if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: "Please upload at least one reference PDF notes file." });
    }

    try {
        if (global.DOMMatrix === undefined) {
            global.DOMMatrix = class DOMMatrix {};
        }
        const pdfParse = require('pdf-parse');
        const aiEngine = require('./ai_engine');

        // Parse all reference files (supports both .pdf and .txt) and combine their text content
        let pdfText = "";
        for (const file of req.files) {
            try {
                const isTxt = file.originalname.toLowerCase().endsWith('.txt');
                if (isTxt) {
                    const text = file.buffer.toString('utf8');
                    pdfText += `\n\n--- CONTENT FROM FILE: ${file.originalname} ---\n` + text;
                } else {
                    const uint8Array = new Uint8Array(file.buffer);
                    const parser = new pdfParse.PDFParse(uint8Array);
                    const data = await parser.getText();
                    pdfText += `\n\n--- CONTENT FROM FILE: ${file.originalname} ---\n` + data.text;
                }
            } catch (pdfErr) {
                console.error(`Failed parsing reference file ${file.originalname}:`, pdfErr.message);
                throw new Error(`Failed parsing reference file ${file.originalname}: ${pdfErr.message}`);
            }
        }

        if (!pdfText.trim()) {
            return res.status(400).json({ error: "The uploaded PDF notes files contain no readable text." });
        }

        // Get topic name for dynamic prompt injection
        const topicRow = await db.get("SELECT topic_name FROM topics WHERE topic_id = ?", [topicId]);
        const topicName = topicRow ? topicRow.topic_name : "Target Topic";

        // Programmatic sanitization helper function
        const sanitizeFieldText = (val) => {
            if (typeof val !== 'string') return '';
            
            // 1. Remove leading question prefixes (e.g. Q. 1, Q1, Q. 1), Q1:, Q1., 1., Q., प्र. 1, प्रश्न 1:)
            let cleaned = val.replace(/^\s*(?:Q\s*\.?\s*\d*\s*[\)\.:\-]?|Question\s*\d*\s*[\)\.:\-]?|प्र\s*\.?\s*\d*\s*[\)\.:\-]?|प्रश्न\s*\d*\s*[\)\.:\-]?|\d+\s*[\)\.:\-]+)\s*/i, '');
            
            // 2. Remove option letter prefixes (e.g. A) content, B. content -> content)
            cleaned = cleaned.replace(/^\s*[A-D]\s*[\)\.:\-]+\s*/i, '');
            
            // 3. Remove citation brackets and page references (e.g. (p. 12), (pp. 4-5), [1], [Ref: Page 4], (Ref: 12))
            cleaned = cleaned.replace(/[\(\[]\s*(?:pp?\.?\s*\d+(?:\s*-\s*\d+)?|Ref\s*:\s*[^\)\]]*|Page\s*\d+|[0-9]+)\s*[\)\]]/gi, '');
            
            // 4. Collapse spaces and preserve newlines (do not strip bold/italic asterisks)
            cleaned = cleaned
                .replace(/[ \t]+/g, ' ')
                .replace(/[ \t]+([\.\?,;])/g, '$1')
                .replace(/[ \t]+$/gm, '')
                .replace(/\r\n/g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();

            // Fix legal citation word-number separation caused by GDoc parsing newlines (e.g. Article\n\n22 -> Article 22)
            const keywords = ['Article', 'Section', 'Amendment', 'Part', 'Schedule', 'Clause', 'Act', 'अनुच्छेद', 'धारा', 'संशोधन', 'भाग', 'अनुसूची', 'अधिनियम'];
            const articleRegex = new RegExp(`\\b(${keywords.join('|')})\\s*\\r?\\n\\r?\\n\\s*(\\d+)\\b`, 'gi');
            cleaned = cleaned.replace(articleRegex, '$1 $2');
            
            return cleaned;
        };

        let insertCount = 0;

        if (tier === 'PRE') {
            // First, split the notes into concepts
            console.log(`[AI Gen] Splitting notes into concepts for topic: ${topicName}`);
            const concepts = await aiEngine.splitNotesIntoConcepts(pdfText, topicName);
            console.log(`[AI Gen] Segments identified: ${concepts.length}. Allocating questions...`);
            
            const mcqs = [];
            for (let i = 0; i < concepts.length; i++) {
                const sub = concepts[i];
                let conceptCount = Math.round(count * (sub.weight / 100));
                if (conceptCount === 0) conceptCount = 1;
                
                // Adjust for the last concept to match exact requested count
                if (i === concepts.length - 1) {
                    const currentTotal = mcqs.length;
                    if (currentTotal + conceptCount !== count) {
                        conceptCount = Math.max(1, count - currentTotal);
                    }
                }
                
                console.log(`[AI Gen] Generating ${conceptCount} MCQs for sub-concept: "${sub.title}"`);
                try {
                    const batch = await aiEngine.generateMCQsFromNotes(pdfText, topicName, sub, conceptCount);
                    mcqs.push(...batch);
                } catch (batchErr) {
                    console.error(`[AI Gen] Batch generation failed for sub-concept "${sub.title}":`, batchErr.message);
                }
            }

            if (mcqs.length === 0) {
                throw new Error("Failed to generate any MCQs across all sub-concepts.");
            }

            const normalizeOpt = (v) => ({ A: '1', B: '2', C: '3', D: '4', E: '5' }[String(v || '').trim().toUpperCase()] || String(v || '1').trim());

            for (const item of mcqs) {
                const normOpt = normalizeOpt(item.correct_option);
                // Insert English MCQ version
                await db.run(`
                    INSERT INTO questions (topic_id, question_text, option_a, option_b, option_c, option_d, correct_option, detailed_explanation, minute_topic_id, language, difficulty)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    topicId,
                    sanitizeFieldText(item.question_en),
                    sanitizeFieldText(item.options_en.A),
                    sanitizeFieldText(item.options_en.B),
                    sanitizeFieldText(item.options_en.C),
                    sanitizeFieldText(item.options_en.D),
                    normOpt,
                    sanitizeFieldText(item.explanation_en),
                    minuteTopicId || null,
                    'EN',
                    difficulty
                ]);

                // Insert Hindi MCQ version
                await db.run(`
                    INSERT INTO questions (topic_id, question_text, option_a, option_b, option_c, option_d, correct_option, detailed_explanation, minute_topic_id, language, difficulty)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    topicId,
                    sanitizeFieldText(item.question_hi),
                    sanitizeFieldText(item.options_hi.A),
                    sanitizeFieldText(item.options_hi.B),
                    sanitizeFieldText(item.options_hi.C),
                    sanitizeFieldText(item.options_hi.D),
                    normOpt,
                    sanitizeFieldText(item.explanation_hi),
                    minuteTopicId || null,
                    'HI',
                    difficulty
                ]);

                insertCount += 2;
            }

            console.log(`[AI Gen] Successfully generated and seeded ${insertCount} Prelims MCQs for Topic ID ${topicId}`);
            return res.status(200).json({
                message: `AI generation successful! Generated and seeded ${insertCount / 2} bilingual MCQs (${insertCount} total database rows).`
            });

        } else if (tier === 'MAINS') {
            // First, split notes into concepts
            console.log(`[AI Gen] Splitting notes into concepts for topic: ${topicName}`);
            const concepts = await aiEngine.splitNotesIntoConcepts(pdfText, topicName);
            console.log(`[AI Gen] Segments identified: ${concepts.length}. Allocating questions...`);

            const mainsQAs = [];
            for (let i = 0; i < concepts.length; i++) {
                const sub = concepts[i];
                let conceptCount = Math.round(count * (sub.weight / 100));
                if (conceptCount === 0) conceptCount = 1;
                
                // Adjust for the last concept to match exact requested count
                if (i === concepts.length - 1) {
                    const currentTotal = mainsQAs.length;
                    if (currentTotal + conceptCount !== count) {
                        conceptCount = Math.max(1, count - currentTotal);
                    }
                }
                
                console.log(`[AI Gen] Generating ${conceptCount} Mains QAs for sub-concept: "${sub.title}"`);
                try {
                    const batch = await aiEngine.generateMainsFromNotes(pdfText, topicName, sub, conceptCount);
                    mainsQAs.push(...batch);
                } catch (batchErr) {
                    console.error(`[AI Gen] Batch generation failed for sub-concept "${sub.title}":`, batchErr.message);
                }
            }

            if (mainsQAs.length === 0) {
                throw new Error("Failed to generate any Mains questions across all sub-concepts.");
            }

            // Get current sequence_order for mains
            const seqResult = await db.get("SELECT MAX(sequence_order) as maxSeq FROM mains_questions WHERE topic_id = ?", [topicId]);
            let currentSeq = seqResult && seqResult.maxSeq ? seqResult.maxSeq : 0;

            for (const item of mainsQAs) {
                currentSeq++;

                let qTextEn = sanitizeFieldText(item.question_en);
                if (!qTextEn.includes("Marks") || !qTextEn.includes("Words")) {
                    qTextEn = `${qTextEn.trim()} (${item.marks || 5} Marks, ${item.word_limit || 50} Words)`;
                }

                let qTextHi = sanitizeFieldText(item.question_hi);
                if (!qTextHi.includes("अंक") || !qTextHi.includes("शब्द")) {
                    qTextHi = `${qTextHi.trim()} (${item.marks || 5} अंक, ${item.word_limit || 50} शब्द)`;
                }

                // Insert English Mains version
                await db.run(`
                    INSERT INTO mains_questions (topic_id, question_text, model_answer, language, sequence_order, minute_topic_id, word_limit)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `, [
                    topicId,
                    qTextEn,
                    sanitizeFieldText(item.answer_en),
                    'EN',
                    currentSeq,
                    minuteTopicId || null,
                    item.word_limit
                ]);

                // Insert Hindi Mains version
                await db.run(`
                    INSERT INTO mains_questions (topic_id, question_text, model_answer, language, sequence_order, minute_topic_id, word_limit)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `, [
                    topicId,
                    qTextHi,
                    sanitizeFieldText(item.answer_hi),
                    'HI',
                    currentSeq,
                    minuteTopicId || null,
                    item.word_limit
                ]);

                insertCount += 2;
            }

            console.log(`[AI Gen] Successfully generated and seeded ${insertCount} Mains descriptive questions for Topic ID ${topicId}`);
            return res.status(200).json({
                message: `AI generation successful! Generated and seeded ${insertCount / 2} bilingual Mains questions (${insertCount} total database rows).`
            });
        }

    } catch (err) {
        console.error("[AI Gen Error] Failed:", err);
        return res.status(500).json({ error: "Failed to generate questions: " + err.message });
    }
});

app.post('/api/admin/inject-pregenerated-questions', async (req, res) => {
    try {
        console.log(`[Inject] Starting direct injection of pre-generated questions for Integration of Rajasthan...`);
        
        const data = require('./integration_questions_data');
        let insertCount = 0;

        // 1. Ensure subtopics exist under Topic 6 (Prelims)
        let preSubEn = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 6 AND language = 'EN' AND minute_topic_name = 'Integration of Rajasthan'");
        if (!preSubEn) {
            await db.run("INSERT INTO minute_topics (topic_id, minute_topic_name, language) VALUES (6, 'Integration of Rajasthan', 'EN')");
            preSubEn = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 6 AND language = 'EN' AND minute_topic_name = 'Integration of Rajasthan'");
        }
        
        let preSubHi = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 6 AND language = 'HI' AND minute_topic_name = 'राजस्थान का एकीकरण'");
        if (!preSubHi) {
            await db.run("INSERT INTO minute_topics (topic_id, minute_topic_name, language) VALUES (6, 'राजस्थान का एकीकरण', 'HI')");
            preSubHi = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 6 AND language = 'HI' AND minute_topic_name = 'राजस्थान का एकीकरण'");
        }

        const preSubtopicIdEn = preSubEn.minute_topic_id;
        const preSubtopicIdHi = preSubHi.minute_topic_id;

        // 2. Ensure subtopics exist under Topic 101 (Mains)
        let mainsSubEn = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 101 AND language = 'EN' AND minute_topic_name = 'Integration of Rajasthan'");
        if (!mainsSubEn) {
            await db.run("INSERT INTO minute_topics (topic_id, minute_topic_name, language) VALUES (101, 'Integration of Rajasthan', 'EN')");
            mainsSubEn = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 101 AND language = 'EN' AND minute_topic_name = 'Integration of Rajasthan'");
        }

        let mainsSubHi = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 101 AND language = 'HI' AND minute_topic_name = 'राजस्थान का एकीकरण'");
        if (!mainsSubHi) {
            await db.run("INSERT INTO minute_topics (topic_id, minute_topic_name, language) VALUES (101, 'राजस्थान का एकीकरण', 'HI')");
            mainsSubHi = await db.get("SELECT minute_topic_id FROM minute_topics WHERE topic_id = 101 AND language = 'HI' AND minute_topic_name = 'राजस्थान का एकीकरण'");
        }

        const mainsSubtopicIdEn = mainsSubEn.minute_topic_id;
        const mainsSubtopicIdHi = mainsSubHi.minute_topic_id;

        // 3. Clean up existing questions for these subtopics
        await db.run("DELETE FROM questions WHERE minute_topic_id IN (?, ?)", [preSubtopicIdEn, preSubtopicIdHi]);
        await db.run("DELETE FROM mains_questions WHERE minute_topic_id IN (?, ?)", [mainsSubtopicIdEn, mainsSubtopicIdHi]);

        // 4. Ingest Prelims MCQs under Topic 6 (using the respective subtopic IDs)
        const normalizeBulkOpt = (v) => ({ A: '1', B: '2', C: '3', D: '4', E: '5' }[String(v || '').trim().toUpperCase()] || String(v || '1').trim());

        for (const item of data.preQuestions) {
            const normOpt = normalizeBulkOpt(item.correct_option);
            // Insert English MCQ version
            await db.run(`
                INSERT INTO questions (topic_id, question_text, option_a, option_b, option_c, option_d, correct_option, detailed_explanation, minute_topic_id, language)
                VALUES (6, ?, ?, ?, ?, ?, ?, ?, ?, 'EN')
            `, [
                item.question_en.trim(),
                item.options_en.A.trim(),
                item.options_en.B.trim(),
                item.options_en.C.trim(),
                item.options_en.D.trim(),
                normOpt,
                item.explanation_en.trim(),
                preSubtopicIdEn
            ]);

            // Insert Hindi MCQ version
            await db.run(`
                INSERT INTO questions (topic_id, question_text, option_a, option_b, option_c, option_d, correct_option, detailed_explanation, minute_topic_id, language)
                VALUES (6, ?, ?, ?, ?, ?, ?, ?, ?, 'HI')
            `, [
                item.question_hi.trim(),
                item.options_hi.A.trim(),
                item.options_hi.B.trim(),
                item.options_hi.C.trim(),
                item.options_hi.D.trim(),
                normOpt,
                item.explanation_hi.trim(),
                preSubtopicIdHi
            ]);

            insertCount += 2;
        }

        // 5. Ingest Mains Q&As under Topic 101 (using the respective subtopic IDs)
        const seqResult = await db.get("SELECT MAX(sequence_order) as maxSeq FROM mains_questions WHERE topic_id = 101", []);
        let currentSeq = seqResult && seqResult.maxSeq ? seqResult.maxSeq : 0;

        for (const item of data.mainsQuestions) {
            currentSeq++;

            // Insert English Mains version
            await db.run(`
                INSERT INTO mains_questions (topic_id, question_text, model_answer, language, sequence_order, minute_topic_id, word_limit)
                VALUES (101, ?, ?, 'EN', ?, ?, ?)
            `, [
                item.question_en.trim() + ` (Marks: ${item.marks}, Word Limit: ${item.word_limit})`,
                item.answer_en.trim(),
                currentSeq,
                mainsSubtopicIdEn,
                item.word_limit
            ]);

            // Insert Hindi Mains version
            await db.run(`
                INSERT INTO mains_questions (topic_id, question_text, model_answer, language, sequence_order, minute_topic_id, word_limit)
                VALUES (101, ?, ?, 'HI', ?, ?, ?)
            `, [
                item.question_hi.trim() + ` (अंक: ${item.marks}, शब्द सीमा: ${item.word_limit})`,
                item.answer_hi.trim(),
                currentSeq,
                mainsSubtopicIdHi,
                item.word_limit
            ]);

            insertCount += 2;
        }

        console.log(`[Inject] Successfully injected ${insertCount} database rows for Integration of Rajasthan.`);
        return res.status(200).json({
            message: `Pregenerated injection successful! Subtopics created. Injected 20 MCQs and 10 Mains Q&As (total ${insertCount} database rows).`
        });

    } catch (err) {
        console.error("[Inject Error] Failed:", err);
        return res.status(500).json({ error: "Failed to inject questions: " + err.message });
    }
});



// --- GET Mains Questions sequential portal (Gated) ---
function shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

function getQuestionMarks(text) {
    const textLower = text.toLowerCase();
    if (
        textLower.includes('10-marks') || 
        textLower.includes('10 marks') || 
        textLower.includes('10-अंक') || 
        textLower.includes('10 अंक') || 
        textLower.includes('150 शब्द') || 
        textLower.includes('150 words') || 
        textLower.includes('100 शब्द') || 
        textLower.includes('100 words')
    ) {
        return 10;
    }
    if (textLower.includes('5-marks') || textLower.includes('5 marks') || textLower.includes('5-अंक') || textLower.includes('5 अंक') || textLower.includes('50 शब्द') || textLower.includes('50 words')) {
        return 5;
    }
    if (textLower.includes('2-marks') || textLower.includes('2 marks') || textLower.includes('2-अंक') || textLower.includes('2 अंक') || textLower.includes('15 शब्द') || textLower.includes('15 words')) {
        return 5; // Enforce new 2026 pattern: upgrade legacy 2-marks to 5-marks
    }
    return 5; // Default fallback
}

function distributeMainsQuestions(allQs, limitVal, targetDifficulty = 'ALL') {
    const shuffledPool = shuffle([...allQs]);
    
    const group10 = [];
    const group5 = [];
    const others = [];
    
    for (const q of shuffledPool) {
        const marks = q.word_limit === 150 || q.word_limit === 100 
            ? 10 
            : (q.word_limit === 50 ? 5 : getQuestionMarks(q.question_text));
            
        if (marks === 10) group10.push(q);
        else if (marks === 5) group5.push(q);
        else others.push(q);
    }
    
    // STRICT MARKS LEVEL FILTERING: Never mix 10-marks into 5-marks section
    if (targetDifficulty === '5_MARKS') {
        return limitVal ? group5.slice(0, limitVal) : group5;
    } else if (targetDifficulty === '10_MARKS') {
        return limitVal ? group10.slice(0, limitVal) : group10;
    }

    if (!limitVal || shuffledPool.length <= limitVal) {
        return shuffledPool;
    }
    
    const selected = [];
    const pools = [group5, group10, others].filter(p => p.length > 0);
    
    if (pools.length > 0) {
        let poolIdx = 0;
        while (selected.length < limitVal) {
            let addedAny = false;
            for (let i = 0; i < pools.length; i++) {
                const currentPool = pools[(poolIdx + i) % pools.length];
                if (currentPool.length > 0) {
                    selected.push(currentPool.shift());
                    addedAny = true;
                    if (selected.length >= limitVal) break;
                }
            }
            if (!addedAny) break;
            poolIdx++;
        }
    }
    
    return selected;
}

app.get('/api/mains/questions', checkSubscription, async (req, res) => {
    const topicIdsStr = req.query.topic_ids;
    const minuteTopicId = req.query.minute_topic_id ? parseInt(req.query.minute_topic_id) : null;
    const language = req.query.language || 'EN';
    const limitVal = req.query.limit ? parseInt(req.query.limit) : (req.query.count ? parseInt(req.query.count) : null);
    const difficultyRaw = req.query.difficulty || req.query.mains_filter || 'ALL'; // '5_MARKS', '10_MARKS', 'ALL'
    let difficulty = difficultyRaw;
    if (difficulty === 'FOUNDATION') difficulty = '5_MARKS';
    if (difficulty === 'ADVANCED') difficulty = '10_MARKS';

    if (!topicIdsStr && !minuteTopicId) {
        return res.status(400).json({ error: "Topic IDs or Minute Topic ID is required." });
    }

    const topicIds = topicIdsStr ? topicIdsStr.split(',').map(Number) : [];

    try {
        let questions;

        if (minuteTopicId) {
            const sql = `
                SELECT mq.*, t.topic_name 
                FROM mains_questions mq
                JOIN topics t ON mq.topic_id = t.topic_id
                WHERE mq.minute_topic_id = ? AND mq.language = ?
            `;
            const params = [minuteTopicId, language];
            let allQs = [];

            if (difficulty === '5_MARKS') {
                allQs = await db.all(sql + ' AND mq.word_limit = 50', params);
            } else if (difficulty === '10_MARKS') {
                allQs = await db.all(sql + ' AND (mq.word_limit = 150 OR mq.word_limit = 100)', params);
            } else {
                allQs = await db.all(sql, params);
            }

            questions = distributeMainsQuestions(allQs, limitVal, difficulty);
        } else {
            let allQs = await db.getMainsQuestions(topicIds, language, difficulty);
            questions = distributeMainsQuestions(allQs, limitVal, difficulty);
        }

        res.status(200).json({ questions });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch Mains questions: " + err.message });
    }
});

// --- Admin Route: Clear Mains Questions for a Topic ---
app.post('/api/admin/clear-mains-questions', async (req, res) => {
    const { topicId } = req.body;
    if (!topicId) {
        return res.status(400).json({ error: "Topic ID is required." });
    }

    try {
        await db.clearMainsQuestions(topicId);
        console.log(`[Admin] Cleared all Mains questions for Topic ID ${topicId}`);
        return res.status(200).json({ message: "Successfully cleared all Mains questions for this topic." });
    } catch (err) {
        return res.status(500).json({ error: "Failed to clear Mains questions: " + err.message });
    }
});

function getImageDimensions(buffer) {
    try {
        if (!buffer || buffer.length < 4) return null;
        
        // 1. PNG check: signature 0x89 0x50 0x4E 0x47
        if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
            if (buffer.length >= 24) {
                const width = buffer.readInt32BE(16);
                const height = buffer.readInt32BE(20);
                return { width, height };
            }
        }
        
        // 2. GIF check: GIF8
        if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
            if (buffer.length >= 10) {
                const width = buffer.readUInt16LE(6);
                const height = buffer.readUInt16LE(8);
                return { width, height };
            }
        }
        
        // 3. JPEG check: signature 0xFF 0xD8
        if (buffer[0] === 0xFF && buffer[1] === 0xD8) {
            let offset = 2;
            while (offset < buffer.length - 8) {
                if (buffer[offset] !== 0xFF) break;
                const marker = buffer[offset + 1];
                if (marker === 0xD9 || marker === 0xDA) break; // SOS or EOI
                
                const length = buffer.readUInt16BE(offset + 2);
                
                if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || 
                    (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
                    const height = buffer.readUInt16BE(offset + 5);
                    const width = buffer.readUInt16BE(offset + 7);
                    return { width, height };
                }
                offset += 2 + length;
            }
        }
    } catch (e) {
        console.warn("[getImageDimensions] Failed parsing dimensions:", e.message);
    }
    return null;
}

function convertMathMLToLaTeX(html) {
    if (!html) return "";
    return html.replace(/<math\b[^>]*>([\s\S]*?)<\/math>/gi, (match) => {
        try {
            let cleanMath = match
                .replace(/<(\/?)[a-z]+:math/gi, '<$1math')
                .replace(/<(\/?)[a-z]+:mrow/gi, '<$1mrow')
                .replace(/<(\/?)[a-z]+:mfrac/gi, '<$1mfrac')
                .replace(/<(\/?)[a-z]+:mi/gi, '<$1mi')
                .replace(/<(\/?)[a-z]+:mo/gi, '<$1mo')
                .replace(/<(\/?)[a-z]+:mn/gi, '<$1mn')
                .replace(/<(\/?)[a-z]+:msup/gi, '<$1msup')
                .replace(/<(\/?)[a-z]+:msub/gi, '<$1msub')
                .replace(/<(\/?)[a-z]+:msqrt/gi, '<$1msqrt')
                .replace(/<(\/?)[a-z]+:mroot/gi, '<$1mroot')
                .replace(/<(\/?)[a-z]+:mtext/gi, '<$1mtext');
            
            const latex = MathMLToLaTeX.convert(cleanMath);
            return `$ ${latex} $`;
        } catch (err) {
            console.error("MathML conversion failed for match:", match, err.message);
            return match;
        }
    });
}

// Helper to convert HTML to text with list numbering preserved
function convertHtmlToTextWithListNumbering(html) {
    let processedHtml = convertMathMLToLaTeX(html);
    
    // Convert all images to safe placeholder strings [IMAGE:width=W&height=H:src]
    // Differentiate between inline images (height < 50) and block images (height >= 50 or no dimensions)
    processedHtml = processedHtml.replace(/<img\s+([^>]*?)>/gi, (match, attrs) => {
        const srcMatch = attrs.match(/src=["']([^"']+)["']/i);
        if (!srcMatch) return "";
        const src = srcMatch[1].replace(/[\r\n\s]+/g, '');
        
        const altMatch = attrs.match(/alt=["']([^"']+)["']/i);
        const altText = altMatch ? altMatch[1] : "";
        
        const isMathFormula = altText.toLowerCase().includes('math') || altText.toLowerCase().includes('equation') || altText.toLowerCase().includes('formula');
        
        let dimensions = "";
        
        // Auto-decode dimensions for base64 PNGs on the fly
        if (src.startsWith('data:image/png;base64,')) {
            const dims = getPngDimensions(src);
            if (dims) {
                dimensions = `width=${dims.width}&height=${dims.height}`;
            }
        }
        
        if (isMathFormula) {
            // Explicit math formula - keep inline
            return `[IMAGE:math:${src}]`;
        }
        
        if (dimensions && dimensions.startsWith('width=')) {
            const wMatch = dimensions.match(/width=(\d+)/);
            const hMatch = dimensions.match(/height=(\d+)/);
            const height = hMatch ? parseInt(hMatch[1]) : 0;
            
            if (height > 0 && height < 60) {
                // Inline / math equation image - keep on same line
                return `[IMAGE:${dimensions}:${src}]`;
            } else {
                // Block image - wrap in newlines
                return `\n[IMAGE:${dimensions}:${src}]\n`;
            }
        }
        // Fallback for no dimensions
        return `\n[IMAGE:${src}]\n`;
    });

    // Strip paragraphs inside table cells to prevent cells from splitting onto newlines
    processedHtml = processedHtml.replace(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi, (match, tag, cellContent) => {
        let cleanCell = cellContent
            .replace(/<p\b[^>]*>/gi, '')
            .replace(/<\/p>/gi, ' ')
            .replace(/<br\s*\/?>/gi, ' ');
        return `<${tag}>${cleanCell}</${tag}>`;
    });

    // Format tables to clean text markdown style (pipes and dashes) for mobile grid rendering
    processedHtml = processedHtml.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (match, tableContent) => {
        let tableText = "\n";
        const rows = tableContent.split(/<\/tr>/gi);
        let headerParsed = false;
        for (const row of rows) {
            if (!row.trim()) continue;
            const cells = row.match(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi);
            if (cells) {
                const cellTexts = cells.map(cell => {
                    return cell.replace(/<[^>]+>/g, '').trim().replace(/\s+/g, ' ');
                });
                if (cellTexts.length > 0) {
                    tableText += `| ${cellTexts.join(' | ')} |\n`;
                    if (!headerParsed) {
                        const dividers = cellTexts.map(() => '---');
                        tableText += `| ${dividers.join(' | ')} |\n`;
                        headerParsed = true;
                    }
                }
            }
        }
        return tableText + "\n";
    });

    // Convert strong/bold tags to markdown **bold**
    processedHtml = processedHtml
        .replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
        .replace(/<b\b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**');

    // Convert headings to markdown — strip inner HTML tags from heading text first to prevent
    // stray <br>/<span> tags from inserting newlines between the "# " prefix and the heading text
    const stripInnerTags = (s) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    processedHtml = processedHtml
        .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (m, t) => `\n# ${stripInnerTags(t)}\n`)
        .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, (m, t) => `\n## ${stripInnerTags(t)}\n`)
        .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (m, t) => `\n### ${stripInnerTags(t)}\n`)
        .replace(/<h4\b[^>]*>([\s\S]*?)<\/h4>/gi, (m, t) => `\n#### ${stripInnerTags(t)}\n`);

    // Find all <ol> groups and number the <li> items
    processedHtml = processedHtml.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (match, olContent) => {
        let index = 1;
        return olContent.replace(/<li>([\s\S]*?)<\/li>/gi, (liMatch, liContent) => {
            return `<p>${index++}. ${liContent}</p>`;
        });
    });
    
    // Replace all <ul> groups' <li> with "- "
    processedHtml = processedHtml.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (match, ulContent) => {
        return ulContent.replace(/<li>([\s\S]*?)<\/li>/gi, (liMatch, liContent) => {
            return `<p>- ${liContent}</p>`;
        });
    });

    // Strip other HTML tags and format paragraphs
    let text = processedHtml
        .replace(/<\/p>/gi, '\n')
        .replace(/<\/div>/gi, '\n')
        .replace(/<\/h[1-6]>/gi, '\n')
        .replace(/<\/li>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '') // remove all other tags
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'");
    
    // Generalized cleanup for subheadings and bullet points that got split onto newlines by mammoth/Google Doc conversion
    const lines = text.split(/\r?\n/);
    const cleanedLines = [];
    for (let idx = 0; idx < lines.length; idx++) {
        let current = lines[idx].trim();
        if (!current) {
            cleanedLines.push("");
            continue;
        }

        // Check if current line is an emoji only (or contains only an emoji and whitespace)
        const isEmojiOnly = /^(?:[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDC00-\uDFFF]|[\u2300-\u23FF])\s*$/.test(current);
        
        if (idx + 1 < lines.length) {
            const next = lines[idx + 1].trim();
            if (next.startsWith(':')) {
                current = current + next;
                idx++; // skip next line
            } else if (isEmojiOnly) {
                // If current line is only an emoji, and the next line is a text title, merge them if the next line is not a main heading or list prefix
                const nextIsListOrHeading = /^(?:Section|Phase|#|-|•|\d+\.)/i.test(next);
                if (!nextIsListOrHeading) {
                    current = current + " " + next;
                    idx++; // skip next line
                    // Now check if the line after that starts with a colon ':'
                    if (idx + 1 < lines.length) {
                        const nextNext = lines[idx + 1].trim();
                        if (nextNext.startsWith(':')) {
                            current = current + nextNext;
                            idx++; // skip nextNext line
                        }
                    }
                }
            }
        }
        
        // Also check if current line is a bullet marker followed by only an emoji, and next line is the text
        const isListBulletEmoji = /^[-•]\s*(?:[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDC00-\uDFFF]|[\u2300-\u23FF])\s*$/.test(current);
        if (isListBulletEmoji && idx + 1 < lines.length) {
            const next = lines[idx + 1].trim();
            current = current + " " + next;
            idx++; // skip next line
        }

        cleanedLines.push(current);
    }
    text = cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n');
    
    return text;
}

function joinMidSentenceLineBreaks(text) {
    if (!text) return "";
    const lines = text.split(/\r?\n/);
    const joinedLines = [];
    
    for (let i = 0; i < lines.length; i++) {
        let current = lines[i].trim();
        if (!current) {
            joinedLines.push("");
            continue;
        }
        
        if (i === lines.length - 1) {
            joinedLines.push(current);
            continue;
        }
        
        let next = lines[i + 1].trim();
        if (!next) {
            joinedLines.push(current);
            continue;
        }
        
        const endsWithTerminal = /[\.\?!।:;]$/.test(current);
        const isHeader = /^(?:Assertion\s*\(A\)|Reason\s*\(R\)|Question\s*\d+|Question|प्रश्न|उत्तर|Explanation|व्याख्या)[:\s]*$/i.test(current) || current.startsWith('#');
        const nextStartsNewBlock = /^(?:[-*•]|[1-5]\.|\w\)|[A-D][\)\.:\-]|Assertion\s*\(A\)(?:\s*[:\-]\s*\S+|\s+\S+)|Reason\s*\(R\)(?:\s*[:\-]\s*\S+|\s+\S+)|कथन\s*[\(\[]\s*A\s*[\)\]](?:\s*[:\-]\s*\S+|\s+\S+)|कारण\s*[\(\[]\s*R\s*[\)\]](?:\s*[:\-]\s*\S+|\s+\S+)|Question|प्रश्न|उत्तर|Explanation|व्याख्या)/i.test(next) || next.startsWith('#');
        
        if (!endsWithTerminal && !isHeader && !nextStartsNewBlock) {
            lines[i + 1] = current + " " + next;
        } else {
            joinedLines.push(current);
        }
    }
    
    return joinedLines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function cleanFieldText(text) {
    if (!text) return "";
    let clean = joinMidSentenceLineBreaks(text).trim();
    
    // 1. Remove trailing double asterisks if they were captured from the next bold trigger
    if (clean.endsWith('**')) {
        clean = clean.slice(0, -2).trim();
    }
    // Also remove leading double asterisks if they are unbalanced
    if (clean.startsWith('**') && !clean.endsWith('**') && (clean.match(/\*\*/g) || []).length === 1) {
        clean = clean.slice(2).trim();
    }

    // 2. Remove leading question number prefixes (e.g. Q. 1, Q1, Q. 1), Question 1:, 1., प्र. 1, प्रश्न 1:)
    // Handles various delimiters like dot, closing bracket, colon, dash.
    // Order matters: प्रश्न must come before प्र to prevent matching only the first character.
    clean = clean.replace(/^\s*(?:Q\s*\.?\s*\d*\s*[\)\.:\-]?|Question\s*\d*\s*[\)\.:\-]?|प्रश्न\s*\d*\s*[\)\.:\-]?|प्र\s*\.?\s*\d*\s*[\)\.:\-]?|\d+\s*[\)\.:\-]+)\s*/i, '');

    // 3. Remove option letter prefixes (e.g. A) content, B. content -> content)
    clean = clean.replace(/^\s*[A-D]\s*[\)\.:\-]+\s*/i, '');

    // 4. Remove citation brackets and page references (e.g. (p. 12), (pp. 4-5), [Ref: Page 4], (Ref: 12)) but preserve pure numbers in brackets/parentheses like [1] or (2) to avoid breaking math/formula indices and lists.
    clean = clean.replace(/[\(\[]\s*(?:pp?\.?\s*\d+(?:\s*-\s*\d+)?|Ref\s*:\s*[^\)\]]*|Page\s*\d+)\s*[\)\]]/gi, '');

    // 5. Remove common conversational boilerplate/wrapper lines
    clean = clean.replace(/^\s*(?:English\s+Version|Hindi\s+Version|English\s+Translation|Hindi\s+Translation|Explanation\s*:?|व्याख्या\s*:?)\s*$/gim, '');

    // Remove common trailing AI conversational wraps from the end of the text
    clean = clean.replace(/\s*(?:Let\s+me\s+know\s+if\s+you\s+would\s+like|Hope\s+this\s+helps|Hope\s+these\s+questions|Here\s+is\s+the\s+first|designed\s+according\s+to\s+your|designed\s+to\s+challenge|following\s+the\s+same\s+strict|highly\s+utility|if\s+you\s+need\s+more)[\s\S]*$/i, '');

    // Format Assertion-Reason questions: put Reason on a new line with a 1-line gap (skip if part of introductory sentence)
    clean = clean.replace(/(?<=^|\n)\s*Reason\s*[\(\[]\s*R\s*[\)\]]\s*[:\-]/gi, '\n\nReason (R):');
    clean = clean.replace(/(?<=^|\n)\s*Assertion\s*[\(\[]\s*A\s*[\)\]]\s*[:\-]/gi, '\n\nAssertion (A):');
    clean = clean.replace(/(?<=^|\n)\s*कारण\s*[\(\[]\s*R\s*[\)\]]\s*[:\-]/g, '\n\nकारण (R):');
    clean = clean.replace(/(?<=^|\n)\s*कथन\s*[\(\[]\s*A\s*[\)\]]\s*[:\-]/g, '\n\nकथन (A):');

    // Format statement-wise questions: put statements on separate lines with a 1-line gap
    clean = clean.replace(/\s*(Statement|कथन)\s*(\d+)\s*[:\.]?\s*/gi, '\n\n$1 $2: ');
    clean = clean.replace(/(?<=^|\n)([1-5])\.\s+(?=[A-Z\u0900-\u097F])/g, '\n\n$1. ');
    clean = clean.replace(/\s*(Which of the statements?\s+given\s+above|Which of the\s+(?:above\s+)?statements?|Select the correct answer|उपरोक्त\s+(?:कथनों\s+)?(?:में\s+से\s+)?कौन|नीचे\s+दिए\s+गए\s+कूट)/gi, '\n\n$1');

    // 6. Collapse spaces and preserve newlines (do not strip bold/italic asterisks)
    clean = clean
        .replace(/[ \t]+/g, ' ')
        .replace(/[ \t]+([\.\?,;])/g, '$1')
        .replace(/[ \t]+$/gm, '')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return clean;
}

function formatMatchTableInQuestionText(qText) {
    if (!qText || (qText.includes('|') && qText.includes('---'))) {
        return qText;
    }

    const lines = qText.split('\n').map(l => l.trim()).filter(Boolean);
    
    const isMatch = lines.some(l => /^(?:Match|सूची|स्तंभ|सुमेलित)/i.test(l)) &&
                    lines.some(l => /^(?:List-I|List I|सूची-I|सूची I|स्तंभ-I|स्तंभ I)/i.test(l)) &&
                    lines.some(l => /^(?:List-II|List II|सूची-II|सूची II|स्तंभ-II|स्तंभ II)/i.test(l));

    if (!isMatch) return qText;

    let intro = [];
    let header1 = '';
    let header2 = '';
    let col1Items = [];
    let col2Items = [];
    let footer = [];

    let state = 'INTRO';

    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];

        if (/^(?:Match List-I with List-II|सूची-I को सूची-II से सुमेलित कीजिए)/i.test(l)) {
            intro.push(l);
            continue;
        }

        if (/^(?:List-I|List I|सूची-I|सूची I|स्तंभ-I|स्तंभ I)/i.test(l) && !header1) {
            header1 = l;
            continue;
        }

        if (/^(?:List-II|List II|सूची-II|सूची II|स्तंभ-II|स्तंभ II)/i.test(l) && !header2) {
            header2 = l;
            continue;
        }

        if (/^(?:Select the correct code|नीचे दिए गए विकल्पों|सही कूट|Choose the correct)/i.test(l)) {
            state = 'FOOTER';
            footer.push(l);
            continue;
        }

        if (state === 'FOOTER') {
            footer.push(l);
            continue;
        }

        if (/^[WXYZABCD]\.\s*/i.test(l)) {
            col1Items.push(l);
        } else if (/^(?:I|II|III|IV|V|1|2|3|4|5)\.\s*/i.test(l)) {
            col2Items.push(l);
        } else {
            if (col2Items.length === col1Items.length && col2Items.length > 0) {
                col2Items[col2Items.length - 1] += ' ' + l;
            } else if (col1Items.length > col2Items.length) {
                col1Items[col1Items.length - 1] += ' ' + l;
            } else if (!header1) {
                intro.push(l);
            }
        }
    }

    if (col1Items.length > 0 && col1Items.length === col2Items.length) {
        let table = [];
        table.push(`| ${header1 || 'List-I'} | ${header2 || 'List-II'} |`);
        table.push(`| :--- | :--- |`);
        for (let j = 0; j < col1Items.length; j++) {
            table.push(`| ${col1Items[j]} | ${col2Items[j]} |`);
        }

        const parts = [];
        if (intro.length) parts.push(intro.join('\n'));
        parts.push(table.join('\n'));
        if (footer.length) parts.push(footer.join('\n'));
        return parts.join('\n\n');
    }

    return qText;
}

// --- Admin Route: Upload and Ingest docx ---
app.post('/api/admin/upload-questions', async (req, res) => {
    return res.status(400).json({ error: "File upload is deprecated. Please use the Google Doc link ingestion pipeline." });
});

app.post('/api/admin/clear-all-questions', async (req, res) => {
    try {
        await db.clearAllQuestions();
        console.log("[Admin] Successfully cleared all questions, Mains Q&As, and user quiz history.");
        res.status(200).json({ message: "All questions and history deleted successfully from the database." });
    } catch (err) {
        res.status(500).json({ error: "Failed to delete database questions: " + err.message });
    }
});

// --- Admin Route: Dashboard Statistics ---
app.get('/api/admin/stats', async (req, res) => {
    try {
        const language = req.query.language || req.headers['x-user-language'] || null;
        const stats = await db.getAdminStats(language);
        res.status(200).json(stats);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch stats: " + err.message });
    }
});

// --- Admin Route: Clear Questions for a Topic ---
app.post('/api/admin/clear-topic-questions', async (req, res) => {
    const { topicId } = req.body;
    if (!topicId) {
        return res.status(400).json({ error: "Topic ID is required." });
    }

    try {
        await db.run("DELETE FROM questions WHERE topic_id = ?", [topicId]);
        console.log(`[Admin] Cleared all questions for Topic ID ${topicId}`);
        return res.status(200).json({ message: "Successfully cleared all questions for this topic." });
    } catch (err) {
        return res.status(500).json({ error: "Failed to clear questions: " + err.message });
    }
});

// --- Admin Route: Clean Old Question Placeholders ---
app.post('/api/admin/clean-placeholders', async (req, res) => {
    try {
        const delPre = await db.run("DELETE FROM questions WHERE minute_topic_id IS NULL");
        const delMains = await db.run("DELETE FROM mains_questions WHERE minute_topic_id IS NULL");
        console.log(`[Admin] Wiped old template question placeholders. Pre: ${delPre.changes}, Mains: ${delMains.changes}`);
        return res.status(200).json({ 
            message: "Successfully erased old template question placeholders.",
            pre_deleted: delPre.changes,
            mains_deleted: delMains.changes
        });
    } catch (err) {
        return res.status(500).json({ error: "Failed to erase placeholders: " + err.message });
    }
});

async function getSettingsFromDb() {
    const defaults = {
        allowScreenshots: false,
        maxCompleteCount: 200,
        maxSubjectCount: 150,
        maxTopicCount: 100,
        maxSubtopicCount: 200,
        welcomePopupImageUrl: '',
        dashboardTitle: 'RPSC RAS Exam Prep',
        dashboardBannerText: '🔥 Practice tests and premium notes are updated for RPSC RAS!',
        inAppLogoUrl: '/logo.jpg',
        themePrimaryColor: '#0EA5E9',
        quizCorrectMarks: '1.33',
        quizNegativeMarks: '0.44'
    };
    try {
        const rows = await db.all("SELECT * FROM app_settings");
        const dbSettings = {};
        rows.forEach(row => {
            if (row.key === 'allowScreenshots') {
                dbSettings[row.key] = row.value === 'true';
            } else if (
                row.key === 'welcomePopupImageUrl' || 
                row.key === 'dashboardTitle' || 
                row.key === 'dashboardBannerText' || 
                row.key === 'inAppLogoUrl' || 
                row.key === 'themePrimaryColor' ||
                row.key === 'quizCorrectMarks' ||
                row.key === 'quizNegativeMarks'
            ) {
                dbSettings[row.key] = row.value !== undefined ? row.value : defaults[row.key];
            } else {
                dbSettings[row.key] = parseInt(row.value) || defaults[row.key];
            }
        });
        return { ...defaults, ...dbSettings };
    } catch (e) {
        console.error("Error reading app_settings from DB:", e.message);
        return defaults;
    }
}
async function saveSettingsToDb(settings) {
    try {
        for (const [key, val] of Object.entries(settings)) {
            await db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)", [key, String(val)]);
        }
    } catch (e) {
        console.error("Error saving app_settings to DB:", e.message);
    }
}

app.get('/api/settings', async (req, res) => {
    const settings = await getSettingsFromDb();
    res.status(200).json(settings);
});

app.post('/api/admin/toggle-screenshots', async (req, res) => {
    const currentSettings = await getSettingsFromDb();
    currentSettings.allowScreenshots = !currentSettings.allowScreenshots;
    await saveSettingsToDb(currentSettings);
    console.log(`[Admin] Toggled allowScreenshots to ${currentSettings.allowScreenshots}`);
    res.status(200).json(currentSettings);
});

app.post('/api/admin/update-limits', async (req, res) => {
    const { maxCompleteCount, maxSubjectCount, maxTopicCount, maxSubtopicCount } = req.body;
    const currentSettings = await getSettingsFromDb();
    
    if (maxCompleteCount !== undefined) currentSettings.maxCompleteCount = parseInt(maxCompleteCount) || 200;
    if (maxSubjectCount !== undefined) currentSettings.maxSubjectCount = parseInt(maxSubjectCount) || 150;
    if (maxTopicCount !== undefined) currentSettings.maxTopicCount = parseInt(maxTopicCount) || 100;
    if (maxSubtopicCount !== undefined) currentSettings.maxSubtopicCount = parseInt(maxSubtopicCount) || 200;
    
    await saveSettingsToDb(currentSettings);
    console.log("[Admin] Updated practice test limit settings in DB:", currentSettings);
    res.status(200).json(currentSettings);
});

app.post('/api/admin/update-popup-image', async (req, res) => {
    const { welcomePopupImageUrl } = req.body;
    const currentSettings = await getSettingsFromDb();
    currentSettings.welcomePopupImageUrl = welcomePopupImageUrl || '';
    await saveSettingsToDb(currentSettings);
    console.log("[Admin] Updated welcomePopupImageUrl in DB:", currentSettings.welcomePopupImageUrl);
    res.status(200).json(currentSettings);
});

app.post('/api/admin/update-ui-settings', async (req, res) => {
    const { dashboardTitle, dashboardBannerText, inAppLogoUrl, themePrimaryColor, quizCorrectMarks, quizNegativeMarks } = req.body;
    const currentSettings = await getSettingsFromDb();

    if (dashboardTitle !== undefined) currentSettings.dashboardTitle = dashboardTitle;
    if (dashboardBannerText !== undefined) currentSettings.dashboardBannerText = dashboardBannerText;
    if (inAppLogoUrl !== undefined) currentSettings.inAppLogoUrl = inAppLogoUrl;
    if (themePrimaryColor !== undefined) currentSettings.themePrimaryColor = themePrimaryColor;
    if (quizCorrectMarks !== undefined) currentSettings.quizCorrectMarks = quizCorrectMarks;
    if (quizNegativeMarks !== undefined) currentSettings.quizNegativeMarks = quizNegativeMarks;

    await saveSettingsToDb(currentSettings);
    console.log("[Admin] Updated UI settings in DB:", currentSettings);
    res.status(200).json(currentSettings);
});

// API to fetch a single question (MCQ, PYQ, or Mains descriptive) by type and ID reference
app.get('/api/pyq-by-ref', checkSubscription, async (req, res) => {
    const { type, id } = req.query;
    if (!type || !id) {
        return res.status(400).json({ error: "Missing type or id query parameters." });
    }
    
    try {
        let question = null;
        if (type === 'pre') {
            question = await db.get("SELECT * FROM questions WHERE question_id = ?", [parseInt(id)]);
            if (question) {
                question.type = 'pre';
                question.id = question.question_id;
            }
        } else if (type === 'pyq') {
            question = await db.get(`
                SELECT pq.*, pe.exam_name, pe.exam_year 
                FROM pyq_questions pq 
                JOIN pyq_exams pe ON pq.exam_id = pe.exam_id 
                WHERE pq.pyq_question_id = ?
            `, [parseInt(id)]);
            if (question) {
                question.type = 'pyq';
                question.id = question.pyq_question_id;
            }
        } else if (type === 'mains') {
            question = await db.get("SELECT * FROM mains_questions WHERE mains_question_id = ?", [parseInt(id)]);
            if (question) {
                question.type = 'mains';
                question.id = question.mains_question_id;
            }
        }
        
        if (!question) {
            return res.status(404).json({ error: "Linked question not found." });
        }
        
        return res.json({ question });
    } catch (e) {
        console.error("Error fetching linked PYQ question:", e);
        return res.status(500).json({ error: "Failed to fetch linked question: " + e.message });
    }
});

// --- PYQs (Previous Years Questions) Routes ---
app.get('/api/pyqs', checkSubscription, async (req, res) => {
    const tier = req.query.tier;
    const examCode = req.query.examCode || req.headers['x-exam-code'] || 'RPSC';
    try {
        let exams;
        if (tier) {
            exams = await db.all("SELECT * FROM pyq_exams WHERE tier_type = ? AND exam_code = ? ORDER BY exam_year DESC", [tier, examCode]);
        } else {
            exams = await db.all("SELECT * FROM pyq_exams WHERE exam_code = ? ORDER BY exam_year DESC, tier_type DESC", [examCode]);
        }
        res.status(200).json({ exams });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch PYQ list: " + err.message });
    }
});

app.get('/api/pyq/questions', checkSubscription, async (req, res) => {
    const examId = parseInt(req.query.exam_id);
    const lang = req.query.language || 'EN';
    if (!examId) {
        return res.status(400).json({ error: "Exam ID is required." });
    }
    try {
        const exam = await db.get("SELECT tier_type FROM pyq_exams WHERE exam_id = ?", [examId]);
        if (!exam) {
            return res.status(404).json({ error: "Exam not found." });
        }
        let questions;
        if (exam.tier_type === 'MAINS') {
            questions = await db.all("SELECT * FROM mains_questions WHERE exam_id = ? AND language = ? ORDER BY sequence_order ASC", [examId, lang]);
        } else {
            questions = await db.getPyqQuestions(examId, lang);
        }
        res.status(200).json({ questions });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch PYQ questions: " + err.message });
    }
});

// Fetch PYQs by subtopic ID for Prelims Practice Integration
app.get('/api/pyq/by-subtopic', checkSubscription, async (req, res) => {
    const minuteTopicId = parseInt(req.query.minute_topic_id);
    const lang = req.query.language || 'EN';
    if (!minuteTopicId) {
        return res.status(400).json({ error: "Minute Topic ID is required." });
    }
    try {
        const questions = await db.all("SELECT * FROM pyq_questions WHERE minute_topic_id = ? AND language = ? ORDER BY sequence_order ASC", [minuteTopicId, lang]);
        res.status(200).json({ questions });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch subtopic PYQs: " + err.message });
    }
});

// Fetch count of PYQs by subtopic ID for Revision Notes and Subject Hub
app.get('/api/pyq/count-by-subtopic', checkSubscription, async (req, res) => {
    const minuteTopicId = parseInt(req.query.minute_topic_id);
    if (!minuteTopicId) {
        return res.status(400).json({ error: "Minute Topic ID is required." });
    }
    try {
        const row = await db.get("SELECT COUNT(*) as count FROM pyq_questions WHERE minute_topic_id = ?", [minuteTopicId]);
        res.status(200).json({ count: row ? row.count : 0 });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch subtopic PYQs count: " + err.message });
    }
});

// Fetch PYQs by subject ID
app.get('/api/pyq/by-subject', checkSubscription, async (req, res) => {
    const subjectId = parseInt(req.query.subject_id);
    const lang = req.query.language || 'EN';
    if (!subjectId) {
        return res.status(400).json({ error: "Subject ID is required." });
    }
    try {
        const questions = await db.all(`
            SELECT pq.* 
            FROM pyq_questions pq
            JOIN topics t ON pq.topic_id = t.topic_id
            JOIN units u ON t.unit_id = u.unit_id
            WHERE u.subject_id = ? AND pq.language = ?
            ORDER BY pq.sequence_order ASC
        `, [subjectId, lang]);
        res.status(200).json({ questions });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch subject PYQs: " + err.message });
    }
});

// Fetch PYQs by list of topic IDs
app.get('/api/pyq/by-topics', checkSubscription, async (req, res) => {
    const topicIdsStr = req.query.topic_ids;
    const lang = req.query.language || 'EN';
    if (!topicIdsStr) {
        return res.status(400).json({ error: "Topic IDs are required." });
    }
    const topicIds = topicIdsStr.split(',').map(id => parseInt(id)).filter(id => !isNaN(id));
    if (topicIds.length === 0) {
        return res.status(400).json({ error: "Invalid Topic IDs." });
    }
    try {
        const placeholders = topicIds.map(() => '?').join(',');
        const questions = await db.all(`
            SELECT pq.* 
            FROM pyq_questions pq
            WHERE pq.topic_id IN (${placeholders}) AND pq.language = ?
            ORDER BY pq.sequence_order ASC
        `, [...topicIds, lang]);
        res.status(200).json({ questions });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch topics PYQs: " + err.message });
    }
});

app.post('/api/admin/create-pyq-exam', async (req, res) => {
    const { name, year, tier } = req.body;
    if (!name || !year || !tier) {
        return res.status(400).json({ error: "Exam Name, Year, and Tier are required." });
    }
    try {
        await db.createPyqExam(name, parseInt(year), tier);
        res.status(200).json({ message: "PYQ Exam created successfully." });
    } catch (err) {
        res.status(500).json({ error: "Failed to create PYQ exam: " + err.message });
    }
});

app.post('/api/admin/clear-pyq-questions', async (req, res) => {
    const { examId } = req.body;
    if (!examId) {
        return res.status(400).json({ error: "Exam ID is required." });
    }
    try {
        const exam = await db.get("SELECT tier_type FROM pyq_exams WHERE exam_id = ?", [examId]);
        if (exam && exam.tier_type === 'MAINS') {
            await db.run("DELETE FROM mains_questions WHERE exam_id = ?", [examId]);
        } else {
            await db.run("DELETE FROM pyq_questions WHERE exam_id = ?", [examId]);
        }
        res.status(200).json({ message: "Successfully cleared all questions for this exam." });
    } catch (err) {
        res.status(500).json({ error: "Failed to clear exam questions: " + err.message });
    }
});

// --- Support / Help Desk Routes ---
app.post('/api/support/query', checkSubscription, async (req, res) => {
    const { userId, queryText } = req.body;
    if (!userId || !queryText) {
        return res.status(400).json({ error: "User ID and Query text are required." });
    }
    try {
        const timestamp = Date.now();
        await db.saveSupportQuery(userId, queryText, timestamp);
        res.status(200).json({ message: "Your query has been submitted to experts successfully. We will resolve it soon!" });
    } catch (err) {
        res.status(500).json({ error: "Failed to submit query: " + err.message });
    }
});

app.get('/api/admin/queries', async (req, res) => {
    try {
        const queries = await db.getSupportQueries();
        res.status(200).json({ queries });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch user queries: " + err.message });
    }
});

app.post('/api/admin/clear-query', async (req, res) => {
    const { queryId } = req.body;
    if (!queryId) {
        return res.status(400).json({ error: "Query ID is required." });
    }
    try {
        await db.clearSupportQuery(queryId);
        res.status(200).json({ message: "Support query cleared/resolved." });
    } catch (err) {
        res.status(500).json({ error: "Failed to clear support query: " + err.message });
    }
});

// --- Admin Uploaded Files History Endpoints ---
app.get('/api/admin/uploaded-files', async (req, res) => {
    try {
        const uploadDir = path.join(__dirname, 'uploaded_files');
        if (!fs.existsSync(uploadDir)) {
            return res.status(200).json({ files: [] });
        }
        const files = fs.readdirSync(uploadDir)
            .filter(f => f.includes('_'))
            .map(f => {
                const parts = f.split('_');
                const timestamp = parseInt(parts[0]);
                const originalName = parts.slice(1).join('_');
                return {
                    filename: f,
                    originalName: originalName,
                    uploadedAt: new Date(timestamp).toLocaleString()
                };
            })
            .sort((a, b) => b.filename.localeCompare(a.filename)); // newest first
        res.status(200).json({ files });
    } catch (err) {
        res.status(500).json({ error: "Failed to list files: " + err.message });
    }
});

app.get('/api/admin/uploaded-files/:filename', (req, res) => {
    const filename = req.params.filename;
    const safeFilename = path.basename(filename);
    const filePath = path.join(__dirname, 'uploaded_files', safeFilename);
    if (fs.existsSync(filePath)) {
        res.download(filePath);
    } else {
        res.status(404).send("File not found.");
    }
});

app.post('/api/admin/delete-file', async (req, res) => {
    const { filename } = req.body;
    if (!filename) {
        return res.status(400).json({ error: "Filename is required." });
    }
    const safeFilename = path.basename(filename);
    const filePath = path.join(__dirname, 'uploaded_files', safeFilename);
    try {
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            return res.status(200).json({ message: "File deleted successfully from disk." });
        } else {
            return res.status(404).json({ error: "File not found on disk." });
        }
    } catch (err) {
        return res.status(500).json({ error: "Failed to delete file: " + err.message });
    }
});

// --- Minute Topics (Subtopics) Routes ---
app.get(['/api/minute-topics', '/api/topics/:topicId/minute-topics', '/topics/:topicId/minute-topics'], async (req, res) => {
    const topicId = parseInt(req.params.topicId || req.query.topic_id);
    const language = req.query.language || req.headers['x-user-language'] || 'EN';
    const month = req.query.month ? parseInt(req.query.month) : null;
    const year = req.query.year ? parseInt(req.query.year) : null;
    const userMobile = req.headers['x-user-mobile'];

    if (!topicId) {
        return res.status(400).json({ error: "Topic ID is required." });
    }
    try {
        let userId = null;
        if (userMobile) {
            const user = await db.getUserByMobile(userMobile);
            if (user) userId = user.user_id;
        }
        const minuteTopics = await db.getMinuteTopicsByTopic(topicId, userId, language, month, year);
        res.status(200).json({ minuteTopics, subtopics: minuteTopics });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch minute topics: " + err.message });
    }
});

app.get('/api/minute-topics/format-stats', checkSubscription, async (req, res) => {
    const minuteTopicId = parseInt(req.query.minute_topic_id);
    const difficulty = req.query.difficulty || 'ALL';
    if (!minuteTopicId) {
        return res.status(400).json({ error: "Minute Topic ID is required." });
    }
    try {
        let userId = req.user?.user_id || null;
        if (!userId && req.headers['x-user-mobile']) {
            const u = await db.getUserByMobile(req.headers['x-user-mobile']);
            if (u) userId = u.user_id;
        }
        const stats = await db.getFormatStatsBySubtopic(minuteTopicId, difficulty, userId);
        res.status(200).json({ stats });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch format stats: " + err.message });
    }
});

app.get('/api/current-affairs/timeframes', async (req, res) => {
    try {
        const timeframes = await db.getCurrentAffairsTimeframes();
        res.status(200).json({ timeframes });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch current affairs timeframes: " + err.message });
    }
});

// Lazy-loaded, AI-compiled Flashcards Route
app.get('/api/flashcards', checkSubscription, async (req, res) => {
    const minuteTopicId = parseInt(req.query.minute_topic_id);
    const language = req.query.language || 'EN';

    if (!minuteTopicId) {
        return res.status(400).json({ error: "Minute Topic ID is required." });
    }

    try {
        // 1. Try to fetch already compiled flashcards from DB
        let flashcards = await db.getFlashcardsBySubtopic(minuteTopicId, language);
        
        if (flashcards && flashcards.length > 0) {
            console.log(`[Flashcard Engine] Loaded ${flashcards.length} cached flashcards for Subtopic ID ${minuteTopicId} (${language})`);
            return res.status(200).json({ flashcards });
        }

        // 2. Fetch the subtopic name and topic name to generate fresh context
        const subtopic = await db.get("SELECT mt.minute_topic_name, t.topic_name FROM minute_topics mt JOIN topics t ON mt.topic_id = t.topic_id WHERE mt.minute_topic_id = ?", [minuteTopicId]);
        
        if (!subtopic) {
            console.log(`[Flashcard Engine] Subtopic ID ${minuteTopicId} not found`);
            return res.status(200).json({ flashcards: [] });
        }

        // 3. Compile cards via Gemini AI Engine using the topic name & subtopic name
        console.log(`[Flashcard Engine] Generating fresh cards for Subtopic: ${subtopic.minute_topic_name} (${language})`);
        const cards = await aiEngine.generateFlashcardsFromTopic(subtopic.minute_topic_name, subtopic.topic_name, language);

        if (cards && Array.isArray(cards)) {
            // Save them into DB cache
            for (const card of cards) {
                if (card.front_text && card.back_text) {
                    await db.insertFlashcard(minuteTopicId, language, card.front_text.trim(), card.back_text.trim());
                }
            }
            // Fetch newly inserted records to get primary keys
            flashcards = await db.getFlashcardsBySubtopic(minuteTopicId, language);
        }

        res.status(200).json({ flashcards: flashcards || [] });
    } catch (err) {
        console.error("[Flashcard Route Error]", err.message);
        res.status(500).json({ error: "Failed to fetch/compile flashcards: " + err.message });
    }
});


// Admin Route: Auto-Enrich Note with AI memory tricks, exam traps, and flowcharts
app.post('/api/admin/enrich-note', async (req, res) => {
    const { noteId } = req.body;
    if (!noteId) {
        return res.status(400).json({ error: "Note ID is required." });
    }

    try {
        // Fetch note from database
        const note = await db.get("SELECT * FROM revision_notes WHERE note_id = ?", [noteId]);
        if (!note) {
            return res.status(404).json({ error: "Note not found." });
        }

        console.log(`[AI Notes Enrichment] Enriching note ID ${noteId}: "${note.title}" via Gemini...`);
        const enrichedText = await aiEngine.enrichRevisionNotes(note.content, note.title);

        // Update database with enriched content
        await db.run("UPDATE revision_notes SET content = ? WHERE note_id = ?", [enrichedText, noteId]);
        
        res.status(200).json({ 
            message: "Note enriched successfully!", 
            noteId: noteId,
            content: enrichedText 
        });
    } catch (err) {
        console.error("[Notes Enrichment Route Error]", err.message);
        res.status(500).json({ error: "Failed to enrich note: " + err.message });
    }
});

app.post('/api/admin/create-minute-topic', async (req, res) => {
    const { topicId, name, language } = req.body;
    if (!topicId || !name) {
        return res.status(400).json({ error: "Topic ID and Subtopic name are required." });
    }
    try {
        await db.createMinuteTopic(topicId, name, language || 'EN');
        res.status(200).json({ message: "Subtopic created successfully." });
    } catch (err) {
        res.status(500).json({ error: "Failed to create subtopic: " + err.message });
    }
});

// Admin Route: Insert a single flashcard manually
app.post('/api/admin/insert-flashcard', async (req, res) => {
    const { minuteTopicId, language, frontText, backText } = req.body;
    if (!minuteTopicId || !language || !frontText || !backText) {
        return res.status(400).json({ error: "minuteTopicId, language, frontText, and backText are required." });
    }

    try {
        await db.insertFlashcard(
            parseInt(minuteTopicId),
            language.toUpperCase(),
            frontText.trim(),
            backText.trim()
        );
        res.status(200).json({ message: "Flashcard inserted successfully." });
    } catch (err) {
        console.error("[Insert Flashcard Route Error]", err.message);
        res.status(500).json({ error: "Failed to insert flashcard: " + err.message });
    }
});

// Admin Route: Insert batch of flashcards manually
app.post('/api/admin/insert-flashcards-batch', async (req, res) => {
    const { minuteTopicId, language, cards } = req.body; // cards: [ { frontText, backText }, ... ]
    if (!minuteTopicId || !language || !cards || !Array.isArray(cards)) {
        return res.status(400).json({ error: "minuteTopicId, language, and cards array are required." });
    }

    try {
        let inserted = 0;
        for (const card of cards) {
            if (card.frontText && card.backText) {
                await db.insertFlashcard(
                    parseInt(minuteTopicId),
                    language.toUpperCase(),
                    card.frontText.trim(),
                    card.backText.trim()
                );
                inserted++;
            }
        }
        res.status(200).json({ message: `Successfully inserted ${inserted} flashcards.` });
    } catch (err) {
        console.error("[Batch Insert Flashcard Route Error]", err.message);
        res.status(500).json({ error: "Failed to insert batch of flashcards: " + err.message });
    }
});

// Admin Route: Clear flashcards for a specific subtopic
app.post('/api/admin/clear-flashcards', async (req, res) => {
    const { minuteTopicId, language } = req.body;
    if (!minuteTopicId || !language) {
        return res.status(400).json({ error: "minuteTopicId and language are required." });
    }

    try {
        await db.run("DELETE FROM flashcards WHERE minute_topic_id = ? AND language = ?", [parseInt(minuteTopicId), language.toUpperCase()]);
        res.status(200).json({ message: "Flashcards cleared successfully." });
    } catch (err) {
        console.error("[Clear Flashcard Route Error]", err.message);
        res.status(500).json({ error: "Failed to clear flashcards: " + err.message });
    }
});

app.post('/api/admin/clear-minute-questions', async (req, res) => {
    const { minuteTopicId } = req.body;
    if (!minuteTopicId) {
        return res.status(400).json({ error: "Subtopic ID is required." });
    }
    try {
        await db.clearMinuteTopicQuestions(minuteTopicId);
        res.status(200).json({ message: "Successfully cleared all questions for this subtopic." });
    } catch (err) {
        res.status(500).json({ error: "Failed to clear subtopic questions: " + err.message });
    }
});

// --- Delete Minute Topic Endpoint ---
app.post('/api/admin/delete-minute-topic', async (req, res) => {
    const { minuteTopicId } = req.body;
    if (!minuteTopicId) {
        return res.status(400).json({ error: "Subtopic ID is required." });
    }
    try {
        await db.run("DELETE FROM questions WHERE minute_topic_id = ?", [minuteTopicId]);
        await db.run("DELETE FROM mains_questions WHERE minute_topic_id = ?", [minuteTopicId]);
        await db.run("DELETE FROM minute_topics WHERE minute_topic_id = ?", [minuteTopicId]);
        console.log(`[Admin] Deleted Subtopic ID ${minuteTopicId}`);
        res.status(200).json({ message: "Subtopic and all its questions deleted successfully." });
    } catch (err) {
        res.status(500).json({ error: "Failed to delete subtopic: " + err.message });
    }
});

// --- Admin: Create Topic Endpoint ---
app.post('/api/admin/create-topic', async (req, res) => {
    const { subjectId, name } = req.body;
    if (!subjectId || !name) {
        return res.status(400).json({ error: "Subject ID and Topic name are required." });
    }
    try {
        const unit = await db.get("SELECT unit_id FROM units WHERE subject_id = ? LIMIT 1", [subjectId]);
        if (!unit) {
            return res.status(400).json({ error: "No syllabus unit found for this subject." });
        }
        await db.run("INSERT INTO topics (unit_id, topic_name) VALUES (?, ?)", [unit.unit_id, name]);
        res.status(200).json({ message: `Parent topic '${name}' created successfully.` });
    } catch (err) {
        res.status(500).json({ error: "Failed to create topic: " + err.message });
    }
});

// --- Admin: Rename Topic/Subtopic Endpoint ---
app.post('/api/admin/rename-item', async (req, res) => {
    const { type, id, newName } = req.body;
    if (!type || !id || !newName) {
        return res.status(400).json({ error: "Type, ID, and new name are required." });
    }
    try {
        if (type === 'topic') {
            await db.run("UPDATE topics SET topic_name = ? WHERE topic_id = ?", [newName, id]);
            res.status(200).json({ message: "Topic renamed successfully." });
        } else if (type === 'subtopic') {
            await db.run("UPDATE minute_topics SET minute_topic_name = ? WHERE minute_topic_id = ?", [newName, id]);
            res.status(200).json({ message: "Subtopic renamed successfully." });
        } else {
            res.status(400).json({ error: "Invalid rename type. Must be 'topic' or 'subtopic'." });
        }
    } catch (err) {
        res.status(500).json({ error: "Failed to rename: " + err.message });
    }
});

// --- Admin Questions Manager Endpoints ---
app.get('/api/admin/all-minute-topics', async (req, res) => {
    const language = req.query.language || 'EN';
    try {
        const minuteTopics = await db.all(`
            SELECT mt.*, t.topic_name FROM minute_topics mt 
            JOIN topics t ON mt.topic_id = t.topic_id 
            WHERE mt.language = ?
        `, [language]);
        res.status(200).json({ minuteTopics });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch all sub-topics: " + err.message });
    }
});

app.get('/api/admin/questions', async (req, res) => {
    const { source, targetId, language } = req.query;
    if (!source || !targetId || !language) {
        return res.status(400).json({ error: "Source, Target ID, and Language are required." });
    }
    const tid = parseInt(targetId);

    try {
        let questions = [];
        if (source === 'PRE_TOPICS') {
            questions = await db.all("SELECT * FROM questions WHERE topic_id = ? AND language = ? ORDER BY question_id DESC", [tid, language]);
        } else if (source === 'PRE_SUBTOPICS') {
            questions = await db.all("SELECT * FROM questions WHERE minute_topic_id = ? AND language = ? ORDER BY question_id DESC", [tid, language]);
        } else if (source === 'MAINS_TOPICS') {
            questions = await db.all("SELECT * FROM mains_questions WHERE topic_id = ? AND language = ? AND exam_id IS NULL ORDER BY mains_question_id DESC", [tid, language]);
        } else if (source === 'MAINS_SUBTOPICS') {
            questions = await db.all("SELECT * FROM mains_questions WHERE minute_topic_id = ? AND language = ? AND exam_id IS NULL ORDER BY mains_question_id DESC", [tid, language]);
        } else if (source === 'EXAMS') {
            const exam = await db.get("SELECT tier_type FROM pyq_exams WHERE exam_id = ?", [tid]);
            if (!exam) {
                return res.status(404).json({ error: "Exam not found." });
            }
            if (exam.tier_type === 'MAINS') {
                questions = await db.all("SELECT * FROM mains_questions WHERE exam_id = ? AND language = ? ORDER BY sequence_order ASC", [tid, language]);
            } else {
                questions = await db.all("SELECT * FROM pyq_questions WHERE exam_id = ? AND language = ? ORDER BY sequence_order ASC", [tid, language]);
            }
        }
        res.status(200).json({ questions });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch manager questions: " + err.message });
    }
});

app.post('/api/admin/update-question', async (req, res) => {
    const { source, questionId, questionText, optionA, optionB, optionC, optionD, correctOption, detailedExplanation, modelAnswer } = req.body;
    if (!source || !questionId) {
        return res.status(400).json({ error: "Source and Question ID are required." });
    }
    const qid = parseInt(questionId);
    const letterMap = { 'A': '1', 'B': '2', 'C': '3', 'D': '4', 'E': '5' };
    const normCorrect = (correctOption && letterMap[correctOption.trim().toUpperCase()]) ? letterMap[correctOption.trim().toUpperCase()] : correctOption;

    try {
        if (source === 'PRE_TOPICS' || source === 'PRE_SUBTOPICS') {
            await db.run(`
                UPDATE questions 
                SET question_text = ?, option_a = ?, option_b = ?, option_c = ?, option_d = ?, correct_option = ?, detailed_explanation = ?
                WHERE question_id = ?
            `, [questionText, optionA, optionB, optionC, optionD, normCorrect, detailedExplanation, qid]);
        } else if (source === 'MAINS_TOPICS' || source === 'MAINS_SUBTOPICS') {
            await db.run(`
                UPDATE mains_questions 
                SET question_text = ?, model_answer = ?
                WHERE mains_question_id = ?
            `, [questionText, modelAnswer, qid]);
        } else if (source === 'EXAMS') {
            const isMainsQ = await db.get("SELECT 1 FROM mains_questions WHERE mains_question_id = ?", [qid]);
            if (isMainsQ) {
                await db.run(`
                    UPDATE mains_questions 
                    SET question_text = ?, model_answer = ?
                    WHERE mains_question_id = ?
                `, [questionText, modelAnswer, qid]);
            } else {
                await db.run(`
                    UPDATE pyq_questions 
                    SET question_text = ?, option_a = ?, option_b = ?, option_c = ?, option_d = ?, correct_option = ?, detailed_explanation = ?
                    WHERE pyq_question_id = ?
                `, [questionText, optionA, optionB, optionC, optionD, normCorrect, detailedExplanation, qid]);
            }
        }
        res.status(200).json({ message: "Question updated successfully." });
    } catch (err) {
        res.status(500).json({ error: "Failed to update question: " + err.message });
    }
});

app.post('/api/admin/delete-question', async (req, res) => {
    const { source, questionId } = req.body;
    if (!source || !questionId) {
        return res.status(400).json({ error: "Source and Question ID are required." });
    }
    const qid = parseInt(questionId);

    try {
        if (source === 'PRE_TOPICS' || source === 'PRE_SUBTOPICS') {
            await db.run("DELETE FROM questions WHERE question_id = ?", [qid]);
        } else if (source === 'MAINS_TOPICS' || source === 'MAINS_SUBTOPICS') {
            await db.run("DELETE FROM mains_questions WHERE mains_question_id = ?", [qid]);
        } else if (source === 'EXAMS') {
            await db.run("DELETE FROM mains_questions WHERE mains_question_id = ?", [qid]);
            await db.run("DELETE FROM pyq_questions WHERE pyq_question_id = ?", [qid]);
        }
        res.status(200).json({ message: "Question deleted successfully." });
    } catch (err) {
        res.status(500).json({ error: "Failed to delete question: " + err.message });
    }
});

// ======================================================
// --- Google Doc Link Ingestion Helper ---
// ======================================================

/**
 * Fetches and converts a Google Doc link to plain text.
 *
 * IMPORTANT: The Google Doc must be shared as "Anyone with the link - Viewer"
 * OR published to web (File → Share → Publish to Web).
 *
 * This function tries two strategies in order:
 *  1. Direct DOCX export via Google Drive export API (best quality, preserves formatting)
 *  2. Fallback to published HTML export (requires "Publish to Web" to be enabled)
 */
async function fetchGoogleDocText(gdocUrl) {
    let fetchUrl = gdocUrl.trim();

    // Extract the Google Doc ID from any standard Google Docs URL format
    const docIdMatch = fetchUrl.match(/\/document\/d\/([a-zA-Z0-9-_]+)/);
    if (!docIdMatch) {
        throw new Error(
            'Invalid Google Doc URL. Please paste the full link from your browser address bar, e.g. https://docs.google.com/document/d/DOCID/edit'
        );
    }

    const docId = docIdMatch[1];

    // --- Strategy 1: Export as DOCX (requires doc shared as "Anyone with the link - Viewer") ---
    try {
        const exportUrl = `https://docs.google.com/document/d/${docId}/export?format=docx`;
        console.log(`[GDoc Export] Attempting DOCX export: ${exportUrl}`);
        const response = await axios.get(exportUrl, {
            responseType: 'arraybuffer',
            timeout: 30000,
            maxRedirects: 10,
            validateStatus: (status) => status < 500  // Don't throw on 4xx, handle them below
        });

        if (response.status === 401 || response.status === 403) {
            // Document is private — throw a clear, actionable error immediately
            throw new Error(
                `ACCESS DENIED (${response.status}): Your Google Doc is private. ` +
                `To fix this:\n` +
                `1. Open your Google Doc\n` +
                `2. Click "Share" (top right)\n` +
                `3. Under "General access", change to "Anyone with the link"\n` +
                `4. Set permission to "Viewer"\n` +
                `5. Click "Done" and try again.`
            );
        }

        if (response.status === 200) {
            const result = await mammoth.convertToHtml({
                arrayBuffer: Buffer.from(response.data),
                convertImage: mammoth.images.inline(async (element) => {
                    const imageBuffer = await element.read();
                    const dimensions = getImageDimensions(imageBuffer);
                    const altAttr = dimensions ? `width=${dimensions.width}&height=${dimensions.height}` : "";
                    return {
                        src: `data:${element.contentType};base64,${imageBuffer.toString('base64')}`,
                        alt: altAttr
                    };
                })
            });
            console.log(`[GDoc Export] Successfully parsed DOCX via mammoth.`);
            return convertHtmlToTextWithListNumbering(result.value);
        }

        console.warn(`[GDoc Export] Unexpected status ${response.status}, trying HTML fallback...`);
    } catch (err) {
        // Re-throw the actionable ACCESS DENIED error immediately — don't fall through
        if (err.message && err.message.startsWith('ACCESS DENIED')) {
            throw err;
        }
        console.warn(`[GDoc Export Warning] DOCX export failed (${err.message}), trying published HTML fallback...`);
    }

    // --- Strategy 2: Published HTML export (requires File → Share → Publish to Web) ---
    try {
        const pubUrl = `https://docs.google.com/document/d/${docId}/pub`;
        console.log(`[GDoc Export] Trying published HTML export: ${pubUrl}`);
        const response = await axios.get(pubUrl, {
            headers: { 'Accept': 'text/html,application/xhtml+xml' },
            timeout: 30000,
            maxRedirects: 10,
            validateStatus: (status) => status < 500
        });

        if (response.status === 401 || response.status === 403 || response.status === 404) {
            throw new Error(
                `ACCESS DENIED (${response.status}): Your Google Doc is private or not published. ` +
                `To fix this, do ONE of the following:\n\n` +
                `OPTION A (Recommended - Share with link):\n` +
                `  1. Open your Google Doc\n` +
                `  2. Click "Share" (top right corner)\n` +
                `  3. Under "General access", select "Anyone with the link"\n` +
                `  4. Set permission to "Viewer" and click "Done"\n\n` +
                `OPTION B (Publish to Web):\n` +
                `  1. Open your Google Doc\n` +
                `  2. Go to File → Share → Publish to Web\n` +
                `  3. Click "Publish"\n` +
                `  4. Copy the published link and paste it here`
            );
        }

        if (response.status === 200) {
            console.log(`[GDoc Export] Successfully fetched published HTML.`);
            return convertHtmlToTextWithListNumbering(response.data);
        }

        throw new Error(`Failed to fetch Google Doc. HTTP status: ${response.status}.`);
    } catch (err) {
        if (err.message && (err.message.startsWith('ACCESS DENIED') || err.message.startsWith('Failed'))) {
            throw err;
        }
        throw new Error(`Network error fetching Google Doc: ${err.message}. Make sure the server has internet access.`);
    }
}


// --- Admin Route: Upload MCQ questions from Google Doc link ---
app.post('/api/admin/upload-questions-from-gdoc', async (req, res) => {
    const topicId = req.body.topicId ? parseInt(req.body.topicId) : null;
    const minuteTopicId = req.body.minuteTopicId ? parseInt(req.body.minuteTopicId) : null;
    const examId = req.body.examId ? parseInt(req.body.examId) : null;
    const language = req.body.language || 'EN';
    const difficulty = req.body.difficulty || 'FOUNDATION';
    const month = req.body.month ? parseInt(req.body.month) : null;
    const year = req.body.year ? parseInt(req.body.year) : null;
    const gdocUrl = req.body.gdocUrl;

    if (!gdocUrl) {
        return res.status(400).json({ error: "Google Doc URL is required." });
    }
    if (!topicId && !minuteTopicId && !examId) {
        return res.status(400).json({ error: "Topic ID, Minute Topic ID, or Exam ID is required." });
    }

    try {
        console.log(`[GDoc Ingest] Fetching Google Doc from: ${gdocUrl}`);
        const rawText = await fetchGoogleDocText(gdocUrl);

        if (!rawText.trim()) {
            return res.status(400).json({ error: "The Google Doc appears to be empty or could not be read. Please ensure the document is published and contains text." });
        }

        // Re-use the same parsing logic as the DOCX upload by creating a fake request body
        // and calling the core parsing logic
        const fakeReq = {
            body: { topicId, minuteTopicId, examId, language },
            file: { buffer: Buffer.from(rawText, 'utf8'), originalname: 'gdoc.txt' }
        };

        // Process via internal handler - replicate the core logic of upload-questions
        let isMains = false;
        let resolvedTopicId = topicId;

        if (minuteTopicId && !resolvedTopicId) {
            const mt = await db.get("SELECT topic_id FROM minute_topics WHERE minute_topic_id = ?", [minuteTopicId]);
            if (mt) resolvedTopicId = mt.topic_id;
        }
        if (resolvedTopicId) {
            const topicRow = await db.get(`
                SELECT s.tier_type FROM topics t
                JOIN units u ON t.unit_id = u.unit_id
                JOIN subjects s ON u.subject_id = s.subject_id
                WHERE t.topic_id = ?`, [resolvedTopicId]);
            if (topicRow && topicRow.tier_type === 'MAINS') isMains = true;
        }
        if (examId) {
            const exam = await db.get("SELECT tier_type FROM pyq_exams WHERE exam_id = ?", [examId]);
            if (!exam) return res.status(404).json({ error: "Exam not found." });
            if (exam.tier_type === 'MAINS') isMains = true;
        }

        if (isMains) {
            // Parse Mains Q&As
            const blocks = rawText.split(/(?=(?:Q\.|प्र\.|प्रश्न\s*\d*[:\.]?))/i);
            const parsedQuestions = [];
            for (const block of blocks) {
                if (!block.trim() || (!block.includes("Answer:") && !block.includes("Answer") && !block.includes("उत्तर:") && !block.includes("उत्तर") && !block.includes("मॉडल उत्तर"))) continue;
                const qMatch = block.match(/(?:Q\.|प्र\.|प्रश्न\s*\d*[:\.]?)([\s\S]*?)(?=(?:\*?\*?(?:Answer|Answer:|उत्तर:|मॉडल उत्तर:|उत्तर|मॉडल उत्तर)\*?\*?))/i);
                const ansMatch = block.match(/(?:\*?\*?(?:Answer|Answer:|उत्तर:|मॉडल उत्तर:|उत्तर|मॉडल उत्तर)\*?\*?)[\s*:]*([\s\S]*?)$/i);
                if (qMatch && ansMatch) {
                    let answerText = ansMatch[1].trim();
                    if (answerText.endsWith("---")) answerText = answerText.substring(0, answerText.length - 3).trim();
                    parsedQuestions.push({ 
                        question_text: await convertLaTeXTextToImages(cleanFieldText(qMatch[1])), 
                        model_answer: await convertLaTeXTextToImages(cleanFieldText(answerText)) 
                    });
                }
            }
            if (parsedQuestions.length === 0) {
                return res.status(400).json({ error: "Could not parse any Mains questions. Please ensure format uses Q. and Answer: triggers." });
            }
            let successCount = 0;
            const seqResult = await db.get("SELECT MAX(sequence_order) as maxSeq FROM mains_questions WHERE topic_id = ? AND language = ?", [resolvedTopicId || 101, language]);
            let currentSeq = seqResult && seqResult.maxSeq ? seqResult.maxSeq : 0;
            for (const q of parsedQuestions) {
                currentSeq++;
                const tgt = resolvedTopicId || 101;
                const mins = minuteTopicId || null;
                const examTarget = examId || null;
                if (examTarget) {
                    await db.run(`INSERT INTO mains_questions (topic_id, question_text, model_answer, language, sequence_order, exam_id) VALUES (?, ?, ?, ?, ?, ?)`, [tgt, q.question_text, q.model_answer, language, currentSeq, examTarget]);
                } else {
                    await db.run(`INSERT INTO mains_questions (topic_id, question_text, model_answer, language, sequence_order, minute_topic_id) VALUES (?, ?, ?, ?, ?, ?)`, [tgt, q.question_text, q.model_answer, language, currentSeq, mins]);
                }
                successCount++;
            }
            console.log(`[GDoc Ingest] Ingested ${successCount} Mains questions.`);
            return res.status(200).json({ message: `Google Doc import successful! Loaded ${successCount} Mains questions.`, inserted_count: successCount });
        } else {
            // Parse Pre MCQs
            const qPattern = /(?:\bQ\s*\.\s*)/i;
            const blocks = rawText.split(qPattern).filter(b => b.trim());
            const parsedQuestions = [];
            for (const block of blocks) {
                const rawLines = block.trim().split('\n').map(l => l.trim()).filter(l => l);
                
                // Pre-merge option letters with images on the next line
                const lines = [];
                for (let i = 0; i < rawLines.length; i++) {
                    const currentLine = rawLines[i];
                    if (/^[A-D1-4]\s*[\)\.:\-\|]$/i.test(currentLine) && i + 1 < rawLines.length && rawLines[i + 1].startsWith('[IMAGE:')) {
                        lines.push(currentLine + " " + rawLines[i + 1]);
                        i++;
                    } else {
                        lines.push(currentLine);
                    }
                }

                let questionLines = [];
                let optionA = '', optionB = '', optionC = '', optionD = '', correctOpt = '', explanationLines = [];
                let parsingExplanation = false;
                let currentOptionState = '';
                let qTopicName = '', qSubtopicName = '';
                
                for (const line of lines) {
                    const trimmedLine = line.trim();
                    
                    // STRICT NUMERIC OPTION MARKERS (1, 2, 3, 4)
                    // We strictly reserve A, B, C, D for statements inside the question body and match columns
                    if (/^(?:1[\)\.:\-\|]|\(1\))\s*/.test(trimmedLine)) {
                        currentOptionState = '1';
                        optionA = cleanFieldText(trimmedLine.replace(/^(?:1[\)\.:\-\|]|\(1\))\s*/, '').trim());
                        continue;
                    }
                    if (/^(?:2[\)\.:\-\|]|\(2\))\s*/.test(trimmedLine)) {
                        currentOptionState = '2';
                        optionB = cleanFieldText(trimmedLine.replace(/^(?:2[\)\.:\-\|]|\(2\))\s*/, '').trim());
                        continue;
                    }
                    if (/^(?:3[\)\.:\-\|]|\(3\))\s*/.test(trimmedLine)) {
                        currentOptionState = '3';
                        optionC = cleanFieldText(trimmedLine.replace(/^(?:3[\)\.:\-\|]|\(3\))\s*/, '').trim());
                        continue;
                    }
                    if (/^(?:4[\)\.:\-\|]|\(4\))\s*/.test(trimmedLine)) {
                        currentOptionState = '4';
                        optionD = cleanFieldText(trimmedLine.replace(/^(?:4[\)\.:\-\|]|\(4\))\s*/, '').trim());
                        continue;
                    }
                    
                    // Single-digit option markers on a line by itself
                    if (/^1$/.test(trimmedLine)) {
                        currentOptionState = '1';
                        continue;
                    }
                    if (/^2$/.test(trimmedLine)) {
                        currentOptionState = '2';
                        continue;
                    }
                    if (/^3$/.test(trimmedLine)) {
                        currentOptionState = '3';
                        continue;
                    }
                    if (/^4$/.test(trimmedLine)) {
                        currentOptionState = '4';
                        continue;
                    }
                    
                    // Answer trigger (strictly numeric 1-5)
                    if (/^(?:Answer|Ans|Correct|उत्तर)[:\s]*([1-5])/i.test(trimmedLine)) {
                        currentOptionState = '';
                        const m = trimmedLine.match(/^(?:Answer|Ans|Correct|उत्तर)[:\s]*([1-5])/i);
                        if (m) {
                            correctOpt = m[1].trim();
                        }
                        parsingExplanation = false;
                        continue;
                    }
                    
                    // Explanation trigger
                    if (/^(?:Explanation|Exp|Solution|उत्तर|व्याख्या)[:\s]/i.test(trimmedLine)) {
                        currentOptionState = '';
                        parsingExplanation = true;
                        explanationLines.push(trimmedLine.replace(/^(?:Explanation|Exp|Solution|उत्तर|व्याख्या)[:\s]/i, '').trim());
                        continue;
                    }

                    // Topic tag trigger
                    if (/^(?:Topic|Syllabus Topic)[:\s]/i.test(trimmedLine)) {
                        currentOptionState = '';
                        parsingExplanation = false;
                        qTopicName = trimmedLine.replace(/^(?:Topic|Syllabus Topic)[:\s]*/i, '').trim();
                        continue;
                    }

                    // Subtopic tag trigger
                    if (/^(?:Subtopic|Sub-topic|Minute Topic)[:\s]/i.test(trimmedLine)) {
                        currentOptionState = '';
                        parsingExplanation = false;
                        qSubtopicName = trimmedLine.replace(/^(?:Subtopic|Sub-topic|Minute Topic)[:\s]*/i, '').trim();
                        continue;
                    }
                    
                    // Append content based on current parsing state
                    if (parsingExplanation) {
                        explanationLines.push(trimmedLine);
                    } else if (currentOptionState === '1') {
                        optionA = optionA ? (optionA + " " + trimmedLine) : trimmedLine;
                    } else if (currentOptionState === '2') {
                        optionB = optionB ? (optionB + " " + trimmedLine) : trimmedLine;
                    } else if (currentOptionState === '3') {
                        optionC = optionC ? (optionC + " " + trimmedLine) : trimmedLine;
                    } else if (currentOptionState === '4') {
                        optionD = optionD ? (optionD + " " + trimmedLine) : trimmedLine;
                    } else {
                        // Skip table headers
                        if (/^(?:Option|Book|Author|Lake|Country|Industrial Region \/ City|Core Manufacturing Sector)$/i.test(trimmedLine)) {
                            continue;
                        }
                        questionLines.push(trimmedLine);
                    }
                }
                
                if (questionLines.length && optionA && optionB && optionC && optionD && correctOpt) {
                    parsedQuestions.push({
                        question_text: await convertLaTeXTextToImages(cleanFieldText(formatMatchTableInQuestionText(questionLines.join('\n')))),
                        option_a: await convertLaTeXTextToImages(optionA),
                        option_b: await convertLaTeXTextToImages(optionB),
                        option_c: await convertLaTeXTextToImages(optionC),
                        option_d: await convertLaTeXTextToImages(optionD),
                        correct_option: correctOpt,
                        detailed_explanation: await convertLaTeXTextToImages(cleanFieldText(explanationLines.join('\n')) || 'See the correct option.'),
                        topic_name: qTopicName,
                        subtopic_name: qSubtopicName
                    });
                }
            }
            if (parsedQuestions.length === 0) {
                return res.status(400).json({ error: "Could not parse any MCQs. Please ensure format uses Q., 1), 2), 3), 4) and Answer: triggers." });
            }
            if (examId) {
                // Check if any parsed question is missing topic or subtopic names
                const missingTags = parsedQuestions.some(q => !q.topic_name || !q.subtopic_name);
                
                // If Gemini API is active, run auto-tagging for missing ones
                if (missingTags && process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MOCK_KEY_FOR_TESTING') {
                    console.log("[GDoc Ingest] Questions lack topic/subtopic tags. Triggering auto-tagging via Gemini...");
                    try {
                        const syllabusList = await db.getSyllabusWithSubtopics(language);
                        
                        // We run auto-tagging in batches of 15 questions
                        const batchSize = 15;
                        for (let i = 0; i < parsedQuestions.length; i += batchSize) {
                            const batch = parsedQuestions.slice(i, i + batchSize);
                            const mapping = await aiEngine.autoTagMCQBatch(batch, syllabusList);
                            
                            // Map classification back to parsed questions
                            if (mapping && Array.isArray(mapping)) {
                                mapping.forEach(item => {
                                    const relativeId = parseInt(item.id);
                                    if (!isNaN(relativeId) && batch[relativeId]) {
                                        if (!batch[relativeId].topic_name) batch[relativeId].topic_name = item.topic;
                                        if (!batch[relativeId].subtopic_name) batch[relativeId].subtopic_name = item.subtopic;
                                    }
                                });
                            }
                        }
                        console.log("[GDoc Ingest] Auto-tagging completed successfully.");
                    } catch (e) {
                        console.error("[GDoc Ingest] Auto-tagging failed:", e.message);
                    }
                }

                // Ingest into pyq_questions
                let successCount = 0;
                const seqResult = await db.get("SELECT MAX(sequence_order) as maxSeq FROM pyq_questions WHERE exam_id = ? AND language = ?", [examId, language]);
                let currentSeq = seqResult && seqResult.maxSeq ? seqResult.maxSeq : 0;

                for (const q of parsedQuestions) {
                    currentSeq++;
                    
                    let resolvedTopicId = topicId;
                    let resolvedMinuteTopicId = minuteTopicId;
                    
                    // Try to resolve topic name if tagged
                    if (q.topic_name) {
                        let row = await db.get(
                            "SELECT topic_id FROM topics WHERE LOWER(TRIM(topic_name)) = LOWER(TRIM(?)) OR LOWER(TRIM(topic_name_hi)) = LOWER(TRIM(?))",
                            [q.topic_name, q.topic_name]
                        );
                        if (!row) {
                            row = await db.get(
                                "SELECT topic_id FROM topics WHERE topic_name LIKE ? OR topic_name_hi LIKE ?",
                                [`%${q.topic_name.trim()}%`, `%${q.topic_name.trim()}%`]
                            );
                        }
                        if (row) {
                            resolvedTopicId = row.topic_id;
                        }
                    }
                    
                    // Try to resolve subtopic name if tagged
                    if (q.subtopic_name) {
                        let row = await db.get(
                            "SELECT minute_topic_id, topic_id FROM minute_topics WHERE LOWER(TRIM(minute_topic_name)) = LOWER(TRIM(?)) OR LOWER(TRIM(minute_topic_name_hi)) = LOWER(TRIM(?))",
                            [q.subtopic_name, q.subtopic_name]
                        );
                        if (!row) {
                            row = await db.get(
                                "SELECT minute_topic_id, topic_id FROM minute_topics WHERE minute_topic_name LIKE ? OR minute_topic_name_hi LIKE ?",
                                [`%${q.subtopic_name.trim()}%`, `%${q.subtopic_name.trim()}%`]
                            );
                        }
                        if (row) {
                            resolvedMinuteTopicId = row.minute_topic_id;
                            if (row.topic_id) resolvedTopicId = row.topic_id;
                        }
                    }
                    
                    await db.run(`
                        INSERT INTO pyq_questions (exam_id, question_text, option_a, option_b, option_c, option_d, correct_option, detailed_explanation, language, sequence_order, topic_id, minute_topic_id)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `, [
                        examId, 
                        q.question_text, 
                        q.option_a, 
                        q.option_b, 
                        q.option_c, 
                        q.option_d, 
                        q.correct_option, 
                        q.detailed_explanation, 
                        language, 
                        currentSeq, 
                        resolvedTopicId, 
                        resolvedMinuteTopicId
                    ]);
                    successCount++;
                }
                console.log(`[GDoc Ingest] Ingested ${successCount} PYQ MCQs.`);
                return res.status(200).json({ message: `Google Doc import successful! Loaded ${successCount} PYQ MCQs.`, inserted_count: successCount });
            } else {
                // Ingest into standard questions
                let successCount = 0;
                for (const q of parsedQuestions) {
                    const tgt = resolvedTopicId || topicId;
                    await db.run(`INSERT INTO questions (topic_id, question_text, option_a, option_b, option_c, option_d, correct_option, detailed_explanation, minute_topic_id, language, difficulty, ca_month, ca_year) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [tgt, q.question_text, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option, q.detailed_explanation, minuteTopicId || null, language, difficulty, month, year]);
                    successCount++;
                }
                console.log(`[GDoc Ingest] Ingested ${successCount} Pre MCQs.`);
                return res.status(200).json({ message: `Google Doc import successful! Loaded ${successCount} MCQs.`, inserted_count: successCount });
            }
        }
    } catch (err) {
        console.error('[GDoc Ingest Error]', err.message);
        if (err.code === 'ECONNREFUSED' || err.code === 'ERR_NETWORK') {
            return res.status(502).json({ error: "Cannot reach Google Docs. Ensure the document is published publicly and the server has internet access." });
        }
        res.status(500).json({ error: "Failed to import from Google Doc: " + err.message });
    }
});

// --- Revision Notes: GET (user-facing) ---
app.get('/api/revision-notes', checkSubscription, async (req, res) => {
    const subjectId = req.query.subject_id ? parseInt(req.query.subject_id) : null;
    const topicId = req.query.topic_id ? parseInt(req.query.topic_id) : null;
    const minuteTopicId = req.query.minute_topic_id ? parseInt(req.query.minute_topic_id) : null;
    const language = req.query.language || 'EN';
    try {
        const notes = await db.getRevisionNotes(subjectId, topicId, minuteTopicId, language);
        res.status(200).json({ notes: notes || [] });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch revision notes: " + err.message });
    }
});

// --- Revision Notes: GET topics (for hierarchical browser) ---
app.get('/api/revision-notes/topics', checkSubscription, async (req, res) => {
    const subjectId = req.query.subject_id ? parseInt(req.query.subject_id) : null;
    const language = req.query.language || 'EN';
    try {
        let query, params;
        if (subjectId) {
            query = `
                SELECT t.topic_id, 
                       CASE WHEN ? = 'HI' THEN COALESCE(t.topic_name_hi, t.topic_name) ELSE t.topic_name END as topic_name, 
                       COUNT(rn.note_id) as note_count
                FROM topics t
                JOIN units u ON t.unit_id = u.unit_id
                LEFT JOIN revision_notes rn ON t.topic_id = rn.topic_id
                WHERE u.subject_id = ?
                GROUP BY t.topic_id, t.topic_name, t.topic_name_hi
                ORDER BY t.topic_id ASC
            `;
            params = [language, subjectId];
        } else {
            query = `
                SELECT t.topic_id, 
                       CASE WHEN ? = 'HI' THEN COALESCE(t.topic_name_hi, t.topic_name) ELSE t.topic_name END as topic_name, 
                       COUNT(rn.note_id) as note_count
                FROM topics t
                LEFT JOIN revision_notes rn ON t.topic_id = rn.topic_id
                GROUP BY t.topic_id, t.topic_name, t.topic_name_hi
                ORDER BY t.topic_id ASC
            `;
            params = [language];
        }
        const rows = await db.all(query, params);
        res.status(200).json({ topics: rows || [] });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch note topics: " + err.message });
    }
});

// --- Revision Notes: GET subtopics under a topic ---
app.get('/api/revision-notes/subtopics', checkSubscription, async (req, res) => {
    const topicId = req.query.topic_id ? parseInt(req.query.topic_id) : null;
    const language = req.query.language || 'EN';
    if (!topicId) return res.status(400).json({ error: "topic_id is required." });
    try {
        const query = `
            SELECT mt.minute_topic_id, mt.minute_topic_name as subtopic_name, COUNT(rn.note_id) as note_count
            FROM minute_topics mt
            LEFT JOIN revision_notes rn ON mt.minute_topic_id = rn.minute_topic_id
            WHERE mt.topic_id = ? AND mt.language = ?
            GROUP BY mt.minute_topic_id, mt.minute_topic_name
            ORDER BY mt.minute_topic_id ASC
        `;
        const rows = await db.all(query, [topicId, language]);
        res.status(200).json({ subtopics: rows || [] });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch note subtopics: " + err.message });
    }
});


// --- Bookmarks Routes ---
app.post('/api/bookmarks/toggle', checkSubscription, async (req, res) => {
    const userMobile = req.headers['x-user-mobile'] || '9876543210';
    const { question_type, question_id } = req.body;
    if (!question_type || !question_id) {
        return res.status(400).json({ error: "Missing question_type or question_id in request body." });
    }
    
    try {
        const existing = await db.get(
            "SELECT bookmark_id FROM user_bookmarks WHERE user_mobile = ? AND question_type = ? AND question_id = ?",
            [userMobile, question_type, parseInt(question_id)]
        );
        
        if (existing) {
            await db.run("DELETE FROM user_bookmarks WHERE bookmark_id = ?", [existing.bookmark_id]);
            return res.status(200).json({ bookmarked: false });
        } else {
            await db.run(
                "INSERT INTO user_bookmarks (user_mobile, question_type, question_id) VALUES (?, ?, ?)",
                [userMobile, question_type, parseInt(question_id)]
            );
            return res.status(200).json({ bookmarked: true });
        }
    } catch (err) {
        console.error("[Bookmarks API] Toggle error:", err);
        return res.status(500).json({ error: "Failed to toggle bookmark: " + err.message });
    }
});

app.get('/api/bookmarks', checkSubscription, async (req, res) => {
    const userMobile = req.headers['x-user-mobile'] || '9876543210';
    try {
        const bookmarkRecords = await db.all(
            "SELECT * FROM user_bookmarks WHERE user_mobile = ? ORDER BY created_at DESC",
            [userMobile]
        );
        
        const bookmarks = [];
        for (const record of bookmarkRecords) {
            let qDetail = null;
            if (record.question_type === 'pre') {
                qDetail = await db.get(`
                    SELECT q.*, t.topic_name, t.topic_name_hi, s.subject_id, s.subject_name, s.subject_name_hi
                    FROM questions q
                    LEFT JOIN topics t ON q.topic_id = t.topic_id
                    LEFT JOIN units u ON t.unit_id = u.unit_id
                    LEFT JOIN subjects s ON u.subject_id = s.subject_id
                    WHERE q.question_id = ?
                `, [record.question_id]);
            } else if (record.question_type === 'pyq') {
                qDetail = await db.get(`
                    SELECT pq.*, pe.exam_name, pe.exam_year, t.topic_name, t.topic_name_hi, s.subject_id, s.subject_name, s.subject_name_hi 
                    FROM pyq_questions pq 
                    JOIN pyq_exams pe ON pq.exam_id = pe.exam_id 
                    LEFT JOIN topics t ON pq.topic_id = t.topic_id
                    LEFT JOIN units u ON t.unit_id = u.unit_id
                    LEFT JOIN subjects s ON u.subject_id = s.subject_id
                    WHERE pq.pyq_question_id = ?
                `, [record.question_id]);
            } else if (record.question_type === 'mains') {
                qDetail = await db.get(`
                    SELECT mq.*, t.topic_name, t.topic_name_hi, s.subject_id, s.subject_name, s.subject_name_hi
                    FROM mains_questions mq
                    LEFT JOIN topics t ON mq.topic_id = t.topic_id
                    LEFT JOIN units u ON t.unit_id = u.unit_id
                    LEFT JOIN subjects s ON u.subject_id = s.subject_id
                    WHERE mq.mains_question_id = ?
                `, [record.question_id]);
            }
            
            if (qDetail) {
                bookmarks.push({
                    bookmark_id: record.bookmark_id,
                    question_type: record.question_type,
                    question_id: record.question_id,
                    created_at: record.created_at,
                    details: qDetail
                });
            }
        }
        res.status(200).json({ bookmarks });
    } catch (err) {
        console.error("[Bookmarks API] Fetch error:", err);
        res.status(500).json({ error: "Failed to fetch bookmarks: " + err.message });
    }
});

// --- Dynamic Hinglish Audio Translator ---
app.post('/api/translate-to-hinglish', checkSubscription, async (req, res) => {
    const { text } = req.body;
    if (!text) {
        return res.status(400).json({ error: "Text field is required in request body." });
    }
    try {
        const aiEngine = require('./ai_engine');
        const hinglishText = await aiEngine.translateToHinglish(text);
        res.status(200).json({ explanation: hinglishText });
    } catch (err) {
        console.error("[Hinglish API] Translation error:", err);
        res.status(500).json({ error: "Translation failed: " + err.message });
    }
});


// --- Revision Notes: GET all (admin-facing) ---
app.get('/api/admin/revision-notes', async (req, res) => {
    try {
        const notes = await db.getAllRevisionNotes();
        res.status(200).json({ notes: notes || [] });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch revision notes: " + err.message });
    }
});

// --- Revision Notes: Upload from Google Doc ---
app.post('/api/admin/upload-revision-note-from-gdoc', async (req, res) => {
    const { title, gdocUrl, subjectId, topicId, minuteTopicId, language } = req.body;

    if (!title || !gdocUrl) {
        return res.status(400).json({ error: "Title and Google Doc URL are required." });
    }

    try {
        console.log(`[RevNote Ingest] Fetching Google Doc from: ${gdocUrl}`);
        const rawText = await fetchGoogleDocText(gdocUrl);

        if (!rawText.trim()) {
            return res.status(400).json({ error: "The Google Doc appears to be empty or could not be read." });
        }

        // Resolve topicId and subjectId if missing from minuteTopicId
        let resolvedSubjectId = subjectId ? parseInt(subjectId) : null;
        let resolvedTopicId = topicId ? parseInt(topicId) : null;

        if (minuteTopicId && (!resolvedTopicId || !resolvedSubjectId)) {
            const metaRow = await db.get(
                "SELECT mt.topic_id, u.subject_id FROM minute_topics mt JOIN topics t ON mt.topic_id = t.topic_id JOIN units u ON t.unit_id = u.unit_id WHERE mt.minute_topic_id = ?",
                [parseInt(minuteTopicId)]
            );
            if (metaRow) {
                if (!resolvedTopicId) resolvedTopicId = metaRow.topic_id;
                if (!resolvedSubjectId) resolvedSubjectId = metaRow.subject_id;
            }
        } else if (!resolvedSubjectId && resolvedTopicId) {
            const topicRow = await db.get(
                "SELECT u.subject_id FROM topics t JOIN units u ON t.unit_id = u.unit_id WHERE t.topic_id = ?",
                [resolvedTopicId]
            );
            if (topicRow) {
                resolvedSubjectId = topicRow.subject_id;
            }
        }

        const result = await db.addRevisionNote(
            title.trim(),
            rawText.trim(),
            resolvedSubjectId,
            resolvedTopicId,
            minuteTopicId ? parseInt(minuteTopicId) : null,
            language || 'EN'
        );

        console.log(`[RevNote Ingest] Saved revision note: "${title}" (ID: ${result.lastID})`);
        res.status(200).json({ message: `Revision note "${title}" imported successfully!`, note_id: result.lastID });
    } catch (err) {
        console.error('[RevNote Ingest Error]', err.message);
        res.status(500).json({ error: "Failed to import revision note from Google Doc: " + err.message });
    }
});

// --- Revision Notes: Upload from DOCX file (supports images, tables, diagrams) ---
app.post('/api/admin/upload-revision-note-docx', async (req, res) => {
    return res.status(400).json({ error: "File upload is deprecated. Please use the Google Doc link ingestion pipeline." });
});

// --- Revision Notes: Delete ---
app.delete('/api/admin/revision-note/:noteId', async (req, res) => {
    const noteId = parseInt(req.params.noteId);
    if (!noteId) return res.status(400).json({ error: "Note ID is required." });
    try {
        await db.deleteRevisionNote(noteId);
        res.status(200).json({ message: "Revision note deleted." });
    } catch (err) {
        res.status(500).json({ error: "Failed to delete revision note: " + err.message });
    }
});

// --- Test Series APIs ---

// 1. Fetch test series scheduled exams with attempt statuses
app.get('/api/test-series/list', async (req, res) => {
    const userId = parseInt(req.query.userId);
    const examCode = req.query.examCode || req.headers['x-exam-code'] || 'RPSC';
    if (!userId) return res.status(400).json({ error: "User ID is required." });
    
    try {
        const exams = await db.getTestSeriesExams(examCode);
        const attempts = await db.getAttemptsHistory(userId);
        
        const testAttemptsMap = {};
        attempts.forEach(a => {
            if (a.attempt_type === 'TEST_SERIES') {
                testAttemptsMap[a.title] = a;
            }
        });
        
        const nowSec = Math.floor(Date.now() / 1000);
        const result = exams.map(e => {
            const attempt = testAttemptsMap[e.title];
            return {
                test_exam_id: e.test_exam_id,
                title: e.title,
                description: e.description,
                test_type: e.test_type,
                duration_minutes: e.duration_minutes,
                total_questions: e.total_questions,
                unlock_timestamp: e.unlock_timestamp,
                is_unlocked: nowSec >= e.unlock_timestamp,
                is_attempted: !!attempt,
                score: attempt ? attempt.score : null,
                total_correct: attempt ? attempt.total_correct : null,
                total_incorrect: attempt ? attempt.total_incorrect : null,
                time_taken_seconds: attempt ? attempt.time_taken_seconds : null,
                attempted_timestamp: attempt ? attempt.attempted_timestamp : null
            };
        });
        
        res.status(200).json(result);
    } catch (err) {
        res.status(500).json({ error: "Failed to load test series: " + err.message });
    }
});

// 2. Fetch questions for a specific test series exam (Security: Omit answers/explanations until submit)
app.get('/api/test-series/questions', checkSubscription, async (req, res) => {
    const examId = parseInt(req.query.examId);
    const language = req.query.language || 'EN';
    if (!examId) return res.status(400).json({ error: "Exam ID is required." });
    
    try {
        const questions = await db.getOrGenerateExamQuestions(examId, language);
        
        const secureQuestions = questions.map(q => {
            const { correct_option, detailed_explanation, ...rest } = q;
            return rest;
        });
        
        res.status(200).json({
            exam_id: examId,
            question_count: secureQuestions.length,
            questions: secureQuestions
        });
    } catch (err) {
        res.status(500).json({ error: "Failed to generate exam questions: " + err.message });
    }
});

// 3. Submit and grade a test series exam
app.post('/api/test-series/submit', checkSubscription, async (req, res) => {
    const { userId, examId, answers, timeTakenSeconds } = req.body;
    if (!userId || !examId || !answers) {
        return res.status(400).json({ error: "User ID, Exam ID, and answers are required." });
    }
    
    try {
        const exam = await db.getTestSeriesExamById(examId);
        if (!exam) return res.status(404).json({ error: "Exam not found." });
        
        let questionIds = [];
        let answersMap = {};
        if (Array.isArray(answers)) {
            questionIds = answers.map(a => Number(a.questionId));
            answers.forEach(a => {
                answersMap[a.questionId] = a.choice;
            });
        } else {
            questionIds = Object.keys(answers).map(Number);
            answersMap = answers;
        }
        
        if (questionIds.length === 0) {
            return res.status(200).json({
                total: 0,
                correct: 0,
                incorrect: 0,
                skipped: 0,
                score: 0.00,
                details: []
            });
        }
        
        const placeholders = questionIds.map(() => '?').join(',');
        const dbQuestions = await db.all(`SELECT * FROM questions WHERE question_id IN (${placeholders})`, questionIds);
        
        const dbQuestionsMap = {};
        for (const q of dbQuestions) {
            dbQuestionsMap[q.question_id] = q;
        }
        
        let correct = 0;
        let incorrect = 0;
        let skipped = 0;
        let omrPenalties = 0;
        const details = [];
        const timestamp = Date.now();
        
        for (const qId of questionIds) {
            const q = dbQuestionsMap[qId];
            if (!q) continue;
            
            const userChoice = answersMap[qId];
            await db.saveQuizAttempt(userId, qId, timestamp);
            
            if (!userChoice) {
                omrPenalties++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: null,
                    correct_answer: q.correct_option,
                    is_correct: false,
                    is_skipped: true,
                    explanation: q.detailed_explanation
                });
            } else if (userChoice === '5' || userChoice.toUpperCase() === 'E') {
                skipped++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: 'E',
                    correct_answer: q.correct_option,
                    is_correct: false,
                    is_skipped: true,
                    explanation: q.detailed_explanation
                });
            } else if (userChoice === q.correct_option) {
                correct++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: userChoice,
                    correct_answer: q.correct_option,
                    is_correct: true,
                    is_skipped: false,
                    explanation: q.detailed_explanation
                });
            } else {
                incorrect++;
                details.push({
                    question_id: qId,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_answer: userChoice,
                    correct_answer: q.correct_option,
                    is_correct: false,
                    is_skipped: false,
                    explanation: q.detailed_explanation
                });
            }
        }
        
        // Dynamic Marking based on DB settings (Default: +1.33 for correct, -0.44 for wrong/blank)
        const settings = await getSettingsFromDb();
        const correctVal = parseFloat(settings.quizCorrectMarks) || 1.3333;
        const negativeVal = parseFloat(settings.quizNegativeMarks) || 0.4444;
        
        // Correct answer gets +correctVal, wrong answer and blank OMR get -negativeVal, E gets 0
        const totalMarks = (correct * correctVal) - (incorrect * negativeVal) - (omrPenalties * negativeVal);
        const roundedScore = Math.round(totalMarks * 100) / 100;
        const isDisqualified = omrPenalties > (questionIds.length * 0.1);
        
        await db.saveAttemptRecord(
            userId,
            'TEST_SERIES',
            exam.title,
            isDisqualified ? 0.00 : roundedScore,
            correct,
            incorrect + omrPenalties,
            questionIds.length,
            timeTakenSeconds || 0
        );
        res.status(200).json({
            total: questionIds.length,
            correct: correct,
            incorrect: incorrect,
            skipped: skipped,
            omrPenalties: omrPenalties,
            isDisqualified: isDisqualified,
            score: isDisqualified ? 0.00 : roundedScore,
            details: details
        });
    } catch (err) {
        res.status(500).json({ error: "Failed to grade exam: " + err.message });
    }
});

// 4. Fetch unified attempts history (Practice + Test Series)
app.get('/api/user/attempts', async (req, res) => {
    const userId = parseInt(req.query.userId);
    if (!userId) return res.status(400).json({ error: "User ID is required." });
    
    try {
        const history = await db.getAttemptsHistory(userId);
        res.status(200).json(history);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch attempt history: " + err.message });
    }
});

// 24/7 Question Worker Status & Control Endpoints
app.get('/api/worker/status', (req, res) => {
    res.json(cloudWorker.getWorkerStatus());
});

app.post('/api/worker/start', (req, res) => {
    res.json(cloudWorker.startWorker());
});

app.post('/api/worker/stop', (req, res) => {
    res.json(cloudWorker.stopWorker());
});

// Get local network IPs
const os = require('os');
function getLocalIpAddresses() {
    const interfaces = os.networkInterfaces();
    const addresses = [];
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                addresses.push({ name, address: iface.address });
            }
        }
    }
    return addresses;
}

// Start Server binding explicitly to 0.0.0.0 (all interfaces)
app.listen(PORT, '0.0.0.0', () => {
    console.log(`====================================================`);
    console.log(` RPSC RAS Exam Prep Backend listening on port ${PORT} `);
    console.log(` Binding to 0.0.0.0 (all network interfaces) `);
    console.log(`====================================================`);
    console.log(`\nLocal Network IP Addresses for your mobile app:`);
    const ips = getLocalIpAddresses();
    if (ips.length === 0) {
        console.log(` [No active local network interfaces found]`);
    } else {
        ips.forEach(ip => {
            console.log(` - ${ip.name}: http://${ip.address}:${PORT}/api`);
        });
    }
    console.log(`====================================================`);

    // Render 24/7 Keepalive Ping: Prevents cloud container from idling
    const renderUrl = process.env.RENDER_EXTERNAL_URL || 'https://rpsc-ras-backend.onrender.com';
    setInterval(async () => {
        try {
            const keepaliveRes = await axios.get(`${renderUrl}/api`, { timeout: 15000 });
            console.log(`[Keepalive] Cloud ping OK (${keepaliveRes.status}) - ${new Date().toLocaleTimeString()}`);
        } catch (pingErr) {
            console.log(`[Keepalive] Cloud ping notice: ${pingErr.message}`);
        }
    }, 10 * 60 * 1000); // Ping every 10 minutes

    // Auto-start continuous generation pipeline after 15s boot grace period
    setTimeout(() => {
        console.log('[Cloud Worker] Launching continuous 24/7 question generation pipeline...');
        cloudWorker.startWorker();
    }, 15000);
});