`task_archive` now finishes an unfinished task when its matching log is committed during the archive, and offers a checked retry if the save still stops. Other writers' changes remain untouched.
