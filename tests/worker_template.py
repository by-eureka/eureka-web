"""A minimal harness checkout for preparing proof projects on disk."""
import json


def write_template(checkout):
    simple = checkout / "examples/simple"
    simple.mkdir(parents=True)
    (simple / "lakefile.toml").write_text('name = "beam_mathlib"\n\n[[lean_lib]]\nname = "Proofs"\n')
    (simple / "lake-manifest.json").write_text('{"packages": []}\n')
    (simple / "lean-toolchain").write_text("leanprover/lean4:v4.35.0\n")
    (simple / "Proofs.lean").write_text("-- root\n")
    (simple / "config.json").write_text(json.dumps({"challenge_module": "Proofs.Challenge", "solution_module": "Proofs.Solution",
                                                    "theorem_names": ["x"], "permitted_axioms": ["propext"]}))
