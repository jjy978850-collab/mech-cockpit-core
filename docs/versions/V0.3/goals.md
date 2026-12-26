# V0.3 Cross-environment control
Core goal: same control core drives Web scene and independent Node simulator via one protocol; comm faults cannot bypass safety gate.
Must: extract pure core (no DOM/Three/WebXR), protocol (Command/Telemetry/Capability/Fault/Event), Node simulator with fault injection, AC01-14 automated tests, metrics.
Not doing: ROS2/UE/AI/multiplayer/humanoid, new arm features.
Acceptance: AC01 core independent; AC02 single core; AC03 one protocol; AC04 dual-env transport (Node x3 + headless Web adapter); AC05 unsupported rejected; AC06 disconnect/telemetry-timeout stop; AC07 expired not executed; AC08 duplicate not repeated; AC09 stale telemetry dropped; AC10 reconnect no auto-resume; AC11 estop latch across reconnect/switch; AC12 collision target/actual; AC13 holding not fabricated/lost; AC14 V0.1/V0.2 regression.
Comm-fault classes >=10 runs each, controllable clock.
