// Text recognition with Apple's Vision framework, run by `osascript -l
// JavaScript - FILE` (the script arrives on stdin). JXA reaches Vision through
// the Objective-C bridge, so this needs nothing that macOS does not ship: no
// compiler, no Command Line Tools, no download.
//
// One line per recognised line of text: x, y, w, h as fractions of the image
// with the origin at the top left, then the text, tab-separated. Vision's own
// boxes have the origin at the bottom left; flipping here keeps the Go side
// free of that.
ObjC.import('Vision');

function run(argv) {
  const req = $.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
  req.usesLanguageCorrection = true;
  const supported = ObjC.deepUnwrap(req.supportedRecognitionLanguagesAndReturnError(null)) || [];
  // English first (it is the primary language), then Cyrillic: without
  // ru/uk Vision reads Cyrillic as look-alike Latin letters.
  const want = ['en-US', 'ru-RU', 'uk-UA'].filter(l => supported.indexOf(l) >= 0);
  if (want.length) req.recognitionLanguages = $(want);

  const handler = $.VNImageRequestHandler.alloc.initWithURLOptions($.NSURL.fileURLWithPath(argv[0]), $());
  const err = Ref();
  if (!handler.performRequestsError($([req]), err)) {
    const e = err[0];
    throw new Error(e && !e.isNil() ? e.localizedDescription.js : 'Vision could not read the image');
  }
  const res = req.results;
  const out = [];
  for (let i = 0; i < res.count; i++) {
    const o = res.objectAtIndex(i);
    const cands = o.topCandidates(1);
    if (!cands.count) continue;
    const text = cands.objectAtIndex(0).string.js.replace(/[\t\r\n]+/g, ' ');
    const b = o.boundingBox;
    out.push([b.origin.x, 1 - b.origin.y - b.size.height, b.size.width, b.size.height, text].join('\t'));
  }
  return out.join('\n');
}
