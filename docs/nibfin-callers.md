# Nibfin's own repositories

Nibfin's own repositories run on the Nibfin App, the Worker and nibfin-host like any
user (Proposal R5.6); the only difference is that their hosts take the newest
nibfin-core `main` image. They need no Nibfin workflow to deliver Issues.

nibfin-core commits no Nibfin workflow. When an Issue closes with `delivered`, Nibfin
Plus asks nibfin-e2e to retest what it affects (Proposal R8.17, R13.3).
