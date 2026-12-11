import base64
import json
import os
import sys

from rapidocr import RapidOCR


try:
    threads = max(1, min(8, int(os.environ.get("DOUYIN_OCR_THREADS", "2"))))
except ValueError:
    threads = 2

engine = RapidOCR(params={
    "EngineConfig.onnxruntime.intra_op_num_threads": threads,
    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
})

for request in sys.stdin:
    try:
        result = engine(base64.b64decode(request.strip(), validate=True), use_cls=False)
        lines = []
        if result.boxes is not None:
            for box, value, score in zip(result.boxes, result.txts, result.scores):
                xs, ys = box[:, 0], box[:, 1]
                lines.append({"text": value, "score": float(score), "left": float(xs.min()),
                              "right": float(xs.max()), "top": float(ys.min()), "bottom": float(ys.max())})
        print(json.dumps({"lines": lines}, ensure_ascii=True), flush=True)
    except Exception as error:
        print(json.dumps({"error": type(error).__name__}), flush=True)
