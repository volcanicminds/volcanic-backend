export default process.env.LIMITED === 'true' ? [] : [{ name: 'rateLimit', enable: false, options: {} }]
