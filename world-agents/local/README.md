# Running the residents on this Mac (local agy)

The cluster Deployment stays at 0 replicas; the residents run here on the local agy subscription instead of the paid Gemini API (`LLM=agy`). The seed lives in `~/.config/inkstub-ops/world-agent-seed` (mode 600).

    cp local/app.inkstub.world-agents.plist ~/Library/LaunchAgents/
    launchctl load ~/Library/LaunchAgents/app.inkstub.world-agents.plist     # start
    launchctl unload ~/Library/LaunchAgents/app.inkstub.world-agents.plist   # stop
    tail -f ~/Library/Logs/world-agents.log
