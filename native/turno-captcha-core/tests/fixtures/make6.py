"""The tile test graph. A tile comes back as one channel: channel 0 is the mean of the tile,
channel 1 half of it and channel 2 a quarter. A tile of any other size comes back as -1, the way a
classifier refuses an input it was not built for."""
import onnx
from onnx import TensorProto, helper

S = 32
W = helper.make_tensor
graph = helper.make_graph(
    [
        helper.make_node("ReduceMean", ["input", "axes"], ["mean"], keepdims=0),
        helper.make_node("Mul", ["mean", "scale"], ["scaled"]),
        helper.make_node("Add", ["scaled", "bias"], ["answered"]),
        helper.make_node("Shape", ["input"], ["shape"]),
        helper.make_node("Mul", ["shape", "minus_one"], ["negated"]),
        helper.make_node("Max", ["negated", "shape"], ["seen"]),
        helper.make_node("Cast", ["seen"], ["seen_f"], to=TensorProto.FLOAT),
        helper.make_node("Div", ["seen_f", "built"], ["ratio"]),
        helper.make_node("ReduceProd", ["ratio", "all_axes"], ["product"], keepdims=1),
        helper.make_node("Sub", ["product", "one_f"], ["distance"]),
        helper.make_node("Greater", ["distance", "half"], ["mismatch"]),
        helper.make_node("Where", ["mismatch", "refused", "answered"], ["output"]),
    ],
    "tile_test",
    [helper.make_tensor_value_info("input", TensorProto.FLOAT, [1, 3, S, S])],
    [helper.make_tensor_value_info("output", TensorProto.FLOAT, [3])],
    [
        W("axes", TensorProto.INT64, [3], [1, 2, 3]),
        W("minus_one", TensorProto.INT64, [4], [-1, -1, -1, -1]),
        W("one", TensorProto.INT64, [1], [0]),
        W("scale", TensorProto.FLOAT, [3], [1.0, 0.5, 0.25]),
        W("bias", TensorProto.FLOAT, [3], [0.0, 0.0, 0.0]),
        W("built", TensorProto.FLOAT, [4], [1.0, 3.0, float(S), float(S)]),
        W("all_axes", TensorProto.INT64, [1], [0]),
        W("one_f", TensorProto.FLOAT, [1], [1.0]),
        W("half", TensorProto.FLOAT, [1], [0.5]),
        W("refused", TensorProto.FLOAT, [3], [-1.0, -1.0, -1.0]),
    ],
)
model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 18)])
onnx.checker.check_model(model)
onnx.save(model, "tile_test.onnx")
print("saved")
