# Mech Cockpit Core

Virtual mech cockpit control core: intent commands, state machine, carrier adapters, telemetry feedback.

Web VR prototype (open index.html). Core logic migratable to Unity (C#), UE (C++), ROS2.

## Layers
Cockpit input -> Intent commands -> Control core (state machine, latch, limits) -> Carrier adapters -> Telemetry feedback

## V0.1
Dual carriers, e-stop latch, fault reset, command timeout, target/actual telemetry separation. Safety self-test 5/5 in page.
