const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
const mediaRouter = require('../routes/media');

function routeHandler() {
  const route = mediaRouter.stack.find(
    layer => layer.route?.path === '/verify' && layer.route.methods.post
  );
  return route.route.stack[route.route.stack.length - 1].handle;
}

function responseStub() {
  return {
    json(body) {
      this.body = body;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
}

test('media route preserves separate model signals and never returns a synthetic probability', async () => {
  const previousUrl = process.env.ALL_INFERENCE_VISION_URL;
  const previousKey = process.env.VISION_API_KEY;
  let authorization;
  const inferenceServer = http.createServer((req, res) => {
    authorization = req.headers.authorization;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      embeddings: [[0.1, 0.2]],
      classifier_scores: [{
        imageGeneration: {
          model: 'image-model-v1',
          classLabel: 'artificial',
          score: 0.73,
        },
        faceManipulation: {
          model: 'face-model-v1',
          classLabel: null,
          score: null,
        },
      }],
      classifier_status: ['partial'],
    }));
  });
  await new Promise(resolve => inferenceServer.listen(0, '127.0.0.1', resolve));
  process.env.ALL_INFERENCE_VISION_URL = `http://127.0.0.1:${inferenceServer.address().port}`;
  process.env.VISION_API_KEY = 'test-key';

  try {
    const req = {
      body: { image: 'encoded-media', intent: 'deepfake' },
      app: { locals: {} },
    };
    const res = responseStub();

    await routeHandler()(req, res);

    assert.equal(res.body.syntheticProbability, null);
    assert.equal(res.body.classifierStatus, 'partial');
    assert.equal(res.body.classifierScores.imageGeneration.score, 0.73);
    assert.equal(res.body.classifierScores.faceManipulation.score, null);
    assert.match(res.body.message, /uncalibrated/);
    assert.equal(authorization, 'Bearer test-key');
  } finally {
    await new Promise(resolve => inferenceServer.close(resolve));
    if (previousUrl === undefined) delete process.env.ALL_INFERENCE_VISION_URL;
    else process.env.ALL_INFERENCE_VISION_URL = previousUrl;
    if (previousKey === undefined) delete process.env.VISION_API_KEY;
    else process.env.VISION_API_KEY = previousKey;
  }
});

test('media route fails explicitly when the combined inference endpoint is not configured', async () => {
  const previousUrl = process.env.ALL_INFERENCE_VISION_URL;
  delete process.env.ALL_INFERENCE_VISION_URL;

  try {
    const res = responseStub();
    await routeHandler()({
      body: { image: 'encoded-media', intent: 'deepfake' },
      app: { locals: {} },
    }, res);

    assert.equal(res.statusCode, 503);
    assert.match(res.body.detail, /ALL_INFERENCE_VISION_URL/);
  } finally {
    if (previousUrl !== undefined) process.env.ALL_INFERENCE_VISION_URL = previousUrl;
  }
});

test('media route fails explicitly when combined inference authentication is not configured', async () => {
  const previousUrl = process.env.ALL_INFERENCE_VISION_URL;
  const previousKey = process.env.VISION_API_KEY;
  process.env.ALL_INFERENCE_VISION_URL = 'http://127.0.0.1:1';
  delete process.env.VISION_API_KEY;

  try {
    const res = responseStub();
    await routeHandler()({
      body: { image: 'encoded-media', intent: 'deepfake' },
      app: { locals: {} },
    }, res);

    assert.equal(res.statusCode, 503);
    assert.match(res.body.error, /authentication is not configured/);
  } finally {
    if (previousUrl === undefined) delete process.env.ALL_INFERENCE_VISION_URL;
    else process.env.ALL_INFERENCE_VISION_URL = previousUrl;
    if (previousKey !== undefined) process.env.VISION_API_KEY = previousKey;
  }
});
