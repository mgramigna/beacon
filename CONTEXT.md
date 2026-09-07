# Beacon

Beacon presents upcoming MBTA boarding departures for three fixed services near Washington Street in Boston.

## Language

**Service**:
One fixed route, concrete boarding stop, and direction: Green-B inbound at 70120, Green-B outbound at 70121, or route 65 inbound at 1272.
_Avoid_: Route (when referring to the whole service)

**Departure**:
A boarding departure at a service's concrete stop. An arrival timestamp alone does not establish a departure.
_Avoid_: Arrival (as a synonym for departure)

**Service day**:
The operating date to which a trip belongs; departures after midnight can belong to the preceding service day. It is not necessarily the local calendar date of a departure timestamp.

**Event identity**:
The combination of service day, trip, concrete stop, and stop sequence identifying a stop event. A timestamp alone is not an event identity.

**Prediction**:
An MBTA predicted stop event, which may carry schedule-based estimates, uncertainty, or cancellation and skipped-stop evidence. Its presence does not by itself establish a live vehicle estimate or an operating guarantee.

**Timetable event**:
An MBTA scheduled stop event describing planned service and its boarding restrictions. It does not establish that the service is running or on time.

**Lookup scope**:
The source kind (predictions or timetable) and fixed service being queried, plus the explicit service day for a timetable lookup. Completeness applies only to that scope, not to all MBTA service.

**Retrieval completeness**:
Whether all response pages for a lookup scope were successfully retrieved within its bounds. Complete retrieval does not mean every returned record has a resolved event identity.

**Revalidation**:
A conditional HTTP check (If-Modified-Since against an exact cached page representation, answered by 304) that may renew a cached source generation's validation instant only after the full page chain is reconstructed and validated. Revalidation is cache machinery, not transit evidence: neither a 304, a validation instant, nor Last-Modified establishes vehicle-observation freshness or proves a prediction is current.

**Unresolved event identity**:
A source record whose full event identity cannot be established from available evidence. The record remains evidence; missing identity parts must not be guessed.

**Complete empty lookup**:
A complete retrieval that returned zero source records. Discarding unusable records does not establish a complete empty lookup.

**Scheduled fallback**:
A timetable departure used when Beacon's reconciliation and eligibility rules permit it, explicitly presented as scheduled rather than predicted.
_Avoid_: Live departure, confirmed departure

**Cancellation**:
Explicit source evidence that a scheduled trip has been removed. Absence of a prediction is not cancellation evidence.

**Skipped stop**:
Explicit source evidence that a trip will not serve a particular scheduled stop, distinct from cancellation of the trip.
