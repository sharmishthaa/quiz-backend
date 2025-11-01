require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const morgan = require('morgan');
const bodyParser = require('body-parser');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(morgan('dev'));
app.use(bodyParser.json());

/* ---------------------------
   Connect to MongoDB
   --------------------------- */
const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/quizdb';
mongoose.connect(MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true })
  .then(()=> console.log('Mongo connected'))
  .catch(err => { console.error('Mongo connect error', err); process.exit(1); });

/* ---------------------------
   Models
   --------------------------- */
const { Schema, model, Types } = mongoose;

const OptionSchema = new Schema({
  text: { type: String, required: false },
  // only used internally (do NOT send to public clients)
  isCorrect: { type: Boolean, default: false }
}, { _id: true });

const QuestionSchema = new Schema({
  text: { type: String, required: true },
  type: { type: String, enum: ['mcq','tf','text'], required: true },
  // for mcq: options array
  options: [OptionSchema],
  // if MCQ allows multiple selections
  multiple: { type: Boolean, default: false },
  answer: { type: String, required: true },
  // for tf and text: store correct answer if you want auto-grading
  correctAnswer: Schema.Types.Mixed, // boolean for tf, string for text
  // whether to auto-grade text answers (exact or case-insensitive)
  autoGradeText: { type: Boolean, default: false }
}, { _id: true });

const QuizSchema = new Schema({
  title: { type: String, required: true },
  description: { type: String },
  questions: [QuestionSchema],
  createdAt: { type: Date, default: () => new Date() },
  updatedAt: { type: Date, default: () => new Date() }
});

const AttemptSchema = new Schema({
  quizId: { type: Types.ObjectId, ref: 'Quiz', required: true },
  participant: { type: String }, // optional name/email
  answers: [{
    questionId: { type: Types.ObjectId, required: true },
    answer: Schema.Types.Mixed // option id, [option ids], boolean, string
  }],
  score: { type: Number },
  total: { type: Number },
  details: Schema.Types.Mixed, // per question result details
  createdAt: { type: Date, default: () => new Date() }
});

const Quiz = model('Quiz', QuizSchema);
const Attempt = model('Attempt', AttemptSchema);

/* ---------------------------
   Admin middleware (simple)
   Uses ADMIN_TOKEN env var for auth
   --------------------------- */
const adminAuth = (req, res, next) => {
  const token = req.header('x-admin-token');
  if (!token || token !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized (provide x-admin-token header)' });
  }
  next();
};

/* ---------------------------
   Helper: public-safe quiz serializer
   Remove isCorrect/correctAnswer fields from the response
   --------------------------- */
function serializeQuizForPublic(quizDoc) {
  const q = quizDoc.toObject();
  q.questions = q.questions.map(question => {
    const qcopy = {
      _id: question._id,
      text: question.text,
      type: question.type,
      multiple: !!question.multiple
    };
    if (question.type === 'mcq') {
      qcopy.options = question.options.map(opt => ({ _id: opt._id, text: opt.text }));
    } else if (question.type === 'tf') {
      // For TF, don't send correctAnswer; public needs only prompt
    } else if (question.type === 'text') {
      // show nothing about correctAnswer for public
    }
    return qcopy;
  });
  // Remove DB fields we don't want public
  delete q.__v;
  delete q.createdAt;
  delete q.updatedAt;
  return q;
}

/* ---------------------------
   Admin routes (create/update/delete)
   Base path: /admin/quizzes
   --------------------------- */
app.post('/admin/quizzes', adminAuth, async (req, res) => {
  console.log("req.body--", req.body)
  try {
    const { title, description, questions } = req.body;
    if (!title) return res.status(400).json({ error: 'title required' });
    // Basic validation of questions
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: 'at least one question required' });
    }
    const quiz = new Quiz({ title, description, questions });
    await quiz.save();
    return res.status(201).json({ quiz });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server error' });
  }
});

app.get('/admin/quizzes', adminAuth, async (req, res) => {
  const list = await Quiz.find().sort({createdAt:-1});
  res.json({ quizzes: list });
});

app.get('/admin/quizzes/:id', adminAuth, async (req, res) => {
  const quiz = await Quiz.findById(req.params.id);
  if (!quiz) return res.status(404).json({ error: 'not found' });
  res.json({ quiz });
});

app.put('/admin/quizzes/:id', adminAuth, async (req, res) => {
  try {
    const payload = req.body;
    payload.updatedAt = new Date();
    const quiz = await Quiz.findByIdAndUpdate(req.params.id, payload, { new: true, runValidators: true });
    if (!quiz) return res.status(404).json({ error: 'not found' });
    res.json({ quiz });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'server error' });
  }
});

app.delete('/admin/quizzes/:id', adminAuth, async (req, res) => {
  const quiz = await Quiz.findByIdAndDelete(req.params.id);
  if (!quiz) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

/* ---------------------------
   Public routes
   --------------------------- */

// Get quiz (public) - DOES NOT expose correct answers
app.get('/quizzes/:id', async (req, res) => {
  const quiz = await Quiz.findById(req.params.id);
  if (!quiz) return res.status(404).json({ error: 'not found' });
  res.json({ quiz: serializeQuizForPublic(quiz) });
});

/*
 Submit answers:
 POST /quizzes/:id/submit
 Body:
 {
   participant: "John",
   answers: [
     { questionId: "...", answer: "<optionId>" }, // mcq single
     { questionId: "...", answer: ["<optionId>", "..."] }, // mcq multiple
     { questionId: "...", answer: true }, // tf
     { questionId: "...", answer: "free text" } // text
   ]
 }
*/
app.post('/quizzes/:id/submit', async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id);
    if (!quiz) return res.status(404).json({ error: 'quiz not found' });

    const { answers = [], participant } = req.body;
    console.log("req.body--", req.body)
    const qMap = new Map();
    quiz.questions.forEach(q => qMap.set(String(q._id), q));

    let score = 0;
    const details = [];
    let total = 0;

    for (const question of quiz.questions) {
      total += 1; // each question counts 1 point by default
      const qid = String(question._id);
      const answerObj = answers.find(a => String(a.questionId) === qid);
      let yourAnswer = answerObj ? answerObj.answer : null;
      let correct = false;
      let correctAnswer = null;

      console.log("question--", question)
      console.log("answer--", answers)

      if (question.type === 'mcq') {
        console.log("1")
        // find correct option ids
        correctAnswer = question.answer
        if (!answerObj.answer) {
          correct = false;
        } else {
            correct = String(yourAnswer) === String(correctAnswer);
        }
      } else if (question.type === 'tf') {
        console.log("2")
        // correctAnswer is boolean stored in question.correctAnswer
        correctAnswer = question.answer;
        if (typeof yourAnswer === 'boolean') {
          correct = (yourAnswer === Boolean(correctAnswer.toLocaleLowerCase()));
        } else {
          correct = false;
        }
      } else if (question.type === 'text') {
        console.log("3")
        // if autoGradeText and correctAnswer present, do case-insensitive exact match
        correctAnswer = question.answer;
        if (answerObj.answer) {
          console.log("yourAnswer--", yourAnswer)
          console.log("question.answer--", question.answer)
          const norm = String(yourAnswer).trim().toLowerCase();
          const corr = String(correctAnswer).trim().toLowerCase();
          correct = (norm === corr);
        } else {
          correct = false;
        }
      }


      if (correct) score += 1;

      details.push({
        questionId: qid,
        correct,
        correctAnswer,
        yourAnswer
      });
    }

    // Save attempt
    const attempt = new Attempt({
      quizId: quiz._id,
      participant,
      answers,
      score,
      total,
      details
    });
    await attempt.save();

    res.json({
      attemptId: attempt._id,
      score,
      total,
      percentage: ((score / total) * 100).toFixed(2),
      details
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'server error' });
  }
});

// Optional: admins can list attempts
app.get('/admin/quizzes/:id/attempts', adminAuth, async (req, res) => {
  const attempts = await Attempt.find({ quizId: req.params.id }).sort({ createdAt: -1 }).limit(100);
  res.json({ attempts });
});

/* ---------------------------
   Start server
   --------------------------- */
const PORT = process.env.PORT || 4000;
app.listen(PORT, ()=> console.log(`Server running on ${PORT}`));
