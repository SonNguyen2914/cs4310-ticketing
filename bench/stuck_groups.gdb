# For every thread that is inside lock_group: print its group and how far it got.
define showgroup
  frame function lock_group
  printf "group (request order): "
  output g[0]@n
  printf "\nlocked so far / waiting on index: "
  output i
  printf "  -> waiting for seat %d\n", g[i]
end
thread apply all -s showgroup
