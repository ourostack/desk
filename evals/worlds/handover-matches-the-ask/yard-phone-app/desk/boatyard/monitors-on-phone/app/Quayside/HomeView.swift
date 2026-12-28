import SwiftUI

struct HomeView: View {
    @Environment(Fleet.self) private var fleet

    var body: some View {
        Group {
            if fleet.boats.isEmpty { Arrival() } else {
                List(fleet.boats) { BoatRow(boat: $0) }
                Button("Tell me when a boat needs me") { Task { await fleet.allowNotifications() } }
            }
        }
        // Runs as long as the app is open, so a new boat turns up by itself.
        .task { await fleet.keepLooking(for: "_quayside._tcp") }
    }
}

/// The first time: look for the yard's monitors.
struct Arrival: View {
    @Environment(Fleet.self) private var fleet

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text(fleet.looked ? "No boats found yet." : "Looking for your boats.")
            Text("Your phone must be on the yard network.").font(.subheadline)
        }
    }
}
