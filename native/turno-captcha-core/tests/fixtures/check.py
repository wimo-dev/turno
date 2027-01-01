"""Design check for the tile test graph, with ONNX Runtime as the reference: 32 by 32 reads a tile's
channels, and any other size is refused by the graph's own input declaration."""
import numpy as np
import onnxruntime as ort

session = ort.InferenceSession("tile_test.onnx", providers=["CPUExecutionProvider"])
x = np.full((1, 3, 32, 32), 0.5, dtype=np.float32)
out = session.run(None, {"input": x})[0]
assert np.allclose(out, [0.5, 0.25, 0.125], atol=1e-6), out
try:
    session.run(None, {"input": np.full((1, 3, 64, 64), 0.5, dtype=np.float32)})
except Exception:
    print("ok: 32 reads a tile, 64 is refused")
else:
    raise SystemExit("the graph accepted a size it was not built for")
