module.exports = {
    apps: [{
        name: 'labwau',
        port: '3006',
        exec_mode: 'cluster',
        instances: 'max',
        script: './.output/server/index.mjs'
    }]
}